// The inspector (UX10, UX13, UX14, UX17, MK8, FL1): sticky header + Open in / Open with…,
// MK8 actions (Rename, Move to…), Content section (`doc`/`config` fields + quiet "Show source",
// always alongside Open in), Info section (human essentials first — Kind, Path, Changed/Updated by
// omitted on folders, Created/Created by, "by an agent" AG12, Owner, plain-word Permissions — then
// quieter technical ID, raw Type, and Revision), and destructive Delete at the foot. Listed-not-got
// atoms (W7) show minimal Info alone.

import type { ComponentType } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { escapeWireJson } from "../../shared/shown";
import { api } from "../api";
import { changeable, plainShown, useHeld } from "../changing";
import { DIRECTORY, isFolder, protectedAppOf, protectedUrnOf } from "../kinds";
import { focusViewTitle, onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { nameOf, userNameOf } from "../names";
import { openIn } from "../opening";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel } from "../protected";
import { me, way, type App, type AtomSeen } from "../state";
import { Banner, Button, Chevron, List, Row, Section } from "../ui/components";
import { ensureCss } from "../ui/css";
import { VaultIcon } from "../ui/icons";
import { columns } from "../ui/layout";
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

/** FL1, UX6: plain-word summary of what the signed-in user can do on this atom. */
function permissionsSummary(held: Record<string, boolean>): string | null {
  if (held["atom.edit"] === undefined) return null;
  const parts = ["view"];
  if (held["atom.edit"] === true) parts.push("edit");
  if (held["atom.delete"] === true) parts.push("delete");
  if (held["atom.share"] === true) parts.push("share");
  if (parts.length === 1) return "Can view only";
  if (parts.length === 2) return `Can ${parts[0]} and ${parts[1]}`;
  return `Can ${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

/** FL1, AG12: resolves plain-word actor and optional "by an agent" provenance indicator. */
function actorParts(userId: string | null | undefined, via: string | true | undefined): { who: string; agent: boolean } | null {
  if (userId === undefined) return null;
  return { who: userNameOf(userId), agent: via !== undefined };
}

/** FL1: owner / directory context where known (for atoms inside one's own or another user's directory). */
function ownerOf(path: readonly AtomSeen[]): string | null {
  const first = path[0];
  if (first === undefined) return null;
  if (me.value?.directory !== null && me.value?.directory !== undefined && first.id === me.value.directory) return "You";
  if (first.urn === "userdirs") {
    const dir = path[1];
    if (dir?.type === DIRECTORY) return dir.id === me.value?.directory ? "You" : nameOf(dir, true);
  }
  return null;
}

const KERNEL_DOC_KEYS = new Set(["name", "type", "system"]);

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
  const got = atom.doc !== undefined;
  const path = way.value.at(-1)?.id === atom.id ? way.value : [atom];
  const protectedUrn = protectedUrnOf(atom, path.at(-2));
  const protectedApp = protectedAppOf(atom, path.at(-2));
  const canOpenProtected = protectedApp !== null && canOpenProtectedApp(protectedApp);
  useEffect(() => {
    if (!got || protectedUrn !== null) {
      setApps([]);
      return;
    }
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
  }, [atom.id, got, protectedUrn]);
  // Close the "Open with" sheet if no other apps remain after a live update.
  useEffect(() => {
    if (choosing && apps.length <= 1) choose(false);
  }, [choosing, apps.length]);
  // MK1, MK2, MK8: what may be done to it, from its way (never calling `/can/` on non-changeable atoms).
  const canChange = changeable(path);
  const actions = useActions(atom, path, canChange);
  const heldPerms = useHeld(canChange ? atom.id : undefined, ["atom.edit", "atom.delete", "atom.share"]);
  const otherUserDir = path[0]?.urn === "userdirs" && path[1]?.type === DIRECTORY && path[1].id !== me.value?.directory;
  const permWords = !got
    ? null
    : protectedUrn !== null
      ? "Protected by avioos"
      : canChange
        ? permissionsSummary(heldPerms)
        : atom.id === me.value?.directory
          ? "Your folder"
          : otherUserDir
            ? "Can view only"
            : "Managed by avioos";
  // W7: never mount registry version probes on a listed-not-got atom.
  const regVersion = got ? registryVersionOf(atom, path) : null;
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
    ...(first || canOpenProtected ? ["inspector:open"] : []),
    ...(others.length > 0 ? ["inspector:others"] : []),
  ];
  useListFocus(article, controlIds, focusViewTitle);
  const fields = Object.entries(atom.doc ?? {}).filter(([key]) => !KERNEL_DOC_KEYS.has(key));
  const configEntries = atom.config && typeof atom.config === "object" ? Object.entries(atom.config) : [];
  // LV6, MK13: keep source string stable when `doc` did not change, escaping BiDi/controls/Unicode-Tags/line-separators for safe rendering.
  const sourceText = useMemo(
    () => (atom.doc !== undefined ? escapeWireJson(JSON.stringify(atom.doc, null, 2)).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") : ""),
    [atom.doc],
  );
  // Two apps of one name are told apart by their scope and version.
  const shared = (app: App) => apps.filter(other => other.name === app.name).length > 1;
  const folder = isFolder(atom);
  const owner = got ? ownerOf(path) : null;
  const updatedBy = got && !folder && atom.updated_at ? actorParts(atom.updated_by, atom.updated_via) : null;
  const createdBy = got && atom.created_at ? actorParts(atom.created_by, atom.created_via) : null;
  const head = (
    <header class="inspector-head">
      <h2 class="inspector-name">
        <bdi dir="auto">{plainShown(displayName)}</bdi>
      </h2>
    </header>
  );
  const insideRow = inside ? (
    <dl class="fields about">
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
    </dl>
  ) : null;
  const openShown = canOpenProtected ? (
    <div class="inspector-open">
      <Button liveId="inspector:open" onClick={() => openProtectedApp(protectedApp, !columns.value)}>
        {protectedOpenLabel(protectedApp)}
      </Button>
    </div>
  ) : first ? (
    <div class="inspector-open">
      <Button liveId="inspector:open" onClick={() => void open(first)}>{`Open in ${asWords(first.name)}`}</Button>
      {others.length > 0 ? (
        <Button liveId="inspector:others" kind="plain" onClick={() => choose(true)}>
          Open with…
        </Button>
      ) : null}
    </div>
  ) : null;
  const protectedNote =
    protectedUrn !== null && !canOpenProtected ? (
      <div class="protected-note" role="status">
        <VaultIcon plain />
        <span>Protected by avioos</span>
      </div>
    ) : null;
  const contentHeadingId = `inspector-content-${atom.id}`;
  const infoHeadingId = `inspector-info-${atom.id}`;
  return (
    <article class="inspector" ref={article}>
      {/* Kept for readers of the screen, it takes no room where it is not drawn. */}
      {stacked && !cut ? (
        <h2 class="inspector-name visually-hidden">
          <bdi dir="auto">{plainShown(displayName)}</bdi>
        </h2>
      ) : null}
      {/* UX20: beside the columns, the inspector's name and its Open in stay at the top of its pane as its fields scroll. */}
      {stacked ? (
        <>
          {cut ? head : null}
          {insideRow}
          {openShown}
        </>
      ) : (
        <div class="inspector-top">
          {head}
          {openShown}
        </div>
      )}
      {failure ? <Banner tone="failure">{failure}</Banner> : null}
      {protectedNote}
      {actions.group}
      {regVersion !== null ? <LazyVersionRuns scope={regVersion.scope} entry={regVersion.entry} version={atom} /> : null}
      {/* FL1, UX17: Content section — user doc/config fields and quiet "Show source" (omitted on W7 listed-not-got atoms). */}
      {got ? (
        <Section id={contentHeadingId} title="Content">
          {fields.length > 0 || configEntries.length > 0 ? (
            <dl class="fields content" aria-labelledby={contentHeadingId}>
              {fields.map(([key, value]) => (
                <div key={key} class="field-row">
                  <dt>
                    <bdi dir="auto">{plainShown(asWords(key))}</bdi>
                  </dt>
                  <dd class={typeof value === "object" && value !== null && !plainList(value) ? "inspector-quiet" : undefined}>
                    <bdi dir="auto">{shownValue(value)}</bdi>
                  </dd>
                </div>
              ))}
              {configEntries.length > 0 ? (
                <div class="field-row">
                  <dt>Config</dt>
                  <dd class="inspector-quiet">{shownValue(atom.config)}</dd>
                </div>
              ) : null}
            </dl>
          ) : null}
          <div class="source-part">
            <Button kind="quiet" expanded={source} onClick={() => showSource(!source)}>
              {source ? "Hide source" : "Show source"}
            </Button>
            {source ? (
              <pre class="source" dir="ltr">
                {sourceText}
              </pre>
            ) : null}
          </div>
        </Section>
      ) : null}
      {/* FL1, UX10, UX14, AG12: Info section — read-only kernel & audit metadata, human essentials first, technical details last in quieter colour. */}
      <Section id={infoHeadingId} title="Info">
        <dl class="fields info" aria-labelledby={infoHeadingId}>
          <div class="field-row">
            <dt>Kind</dt>
            <dd>{folder ? "Folder" : "Document"}</dd>
          </div>
          <div class="field-row">
            <dt>Path</dt>
            <dd>
              {path.map((step, i) => (
                <>
                  {i > 0 ? " › " : null}
                  <bdi dir="auto">{plainShown(nameOf(step))}</bdi>
                </>
              ))}
            </dd>
          </div>
          {got && atom.updated_at && !folder ? (
            <div class="field-row">
              <dt>Changed</dt>
              <dd>{saidWhenFully(atom.updated_at)}</dd>
            </div>
          ) : null}
          {updatedBy !== null ? (
            <div class="field-row">
              <dt>Updated by</dt>
              <dd>
                <bdi dir="auto">{plainShown(updatedBy.who)}</bdi>
                {updatedBy.agent ? " · by an agent" : null}
              </dd>
            </div>
          ) : null}
          {got && atom.created_at ? (
            <div class="field-row">
              <dt>Created</dt>
              <dd>{saidWhenFully(atom.created_at)}</dd>
            </div>
          ) : null}
          {createdBy !== null ? (
            <div class="field-row">
              <dt>Created by</dt>
              <dd>
                <bdi dir="auto">{plainShown(createdBy.who)}</bdi>
                {createdBy.agent ? " · by an agent" : null}
              </dd>
            </div>
          ) : null}
          {owner !== null ? (
            <div class="field-row">
              <dt>Owner</dt>
              <dd>
                <bdi dir="auto">{plainShown(owner)}</bdi>
              </dd>
            </div>
          ) : null}
          {permWords !== null ? (
            <div class="field-row">
              <dt>Permissions</dt>
              <dd>{permWords}</dd>
            </div>
          ) : null}
          {got ? (
            <div class="field-row">
              <dt>ID</dt>
              <dd class="inspector-quiet">{atom.id}</dd>
            </div>
          ) : null}
          {/* UX10, MK13: raw type name in quieter colour, sanitized and BiDi-isolated. */}
          <div class="field-row">
            <dt>Type</dt>
            <dd class="inspector-quiet">
              <bdi dir="auto">{plainShown(atom.type)}</bdi>
            </dd>
          </div>
          {got && atom.revision !== undefined ? (
            <div class="field-row">
              <dt>Revision</dt>
              <dd class="inspector-quiet">{String(atom.revision)}</dd>
            </div>
          ) : null}
        </dl>
      </Section>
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
  return plainShown(String(value));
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
