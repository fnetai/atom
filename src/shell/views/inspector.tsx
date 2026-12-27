// The inspector (UX10, UX13, UX14, UX17, MK8, FL1): sticky header + Open / Read in Explorer /
// Open with…, MK8 actions (Rename, Move to…), Content section (user doc/config fields, hiding raw
// file doc.text), Info section (Kind, Path, Changed/Updated by including folders when known, Owner,
// plain-word Permissions), closed "More" disclosure (Created/Created by, ID, Type, Revision, plus
// Show source on folders), destructive Delete at the foot, and quiet Show source last on non-file
// documents (omitted on atom.file*). Listed-not-got atoms (W7) show minimal Info alone.

import type { ComponentType } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { escapeWireJson } from "../../shared/shown";
import { api } from "../api";
import { changeable, plainShown, useHeld } from "../changing";
import { DIRECTORY, iconKindOf, isFolder, kindLabelOf, protectedAppOf, protectedUrnOf, readable } from "../kinds";
import { focusViewTitle, onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { nameOf, userNameOf } from "../names";
import { openIn, resolveAppsForAtom } from "../opening";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel } from "../protected";
import { me, way, type App, type AtomSeen } from "../state";
import { Banner, Button, Chevron, List, Section } from "../ui/components";
import { Row } from "../ui/row";
import { ensureCss } from "../ui/css";
import { AtomKindIcon, VaultIcon } from "../ui/icons";
import { KeyValue } from "../ui/key-value";
import { columns } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidDate, saidWhenFully } from "../when-fully";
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

/** Optional preview header shown in Columns view beside the column strip. */
export interface InspectorPreview {
  onOpen: () => void;
  onReadInExplorer?: () => void;
  showSpaceHint?: boolean;
  parent?: AtomSeen;
}

/**
 * `stacked`: where Atoms is a stack, the top bar names the atom; the heading is drawn only where
 * the top bar cuts the name, and is kept for readers of the screen either way (UX13).
 * `atom` may be a light row (`fields=light`); when readable and missing `doc`, the full atom is
 * fetched on demand while the information panel is shown so list endpoints never fetch `doc`.
 */
export function Inspector({
  atom,
  path: givenPath,
  inside,
  stacked,
  note,
  preview,
  hideOpen,
  hideTitle,
  hideAppsFailure,
}: {
  atom: AtomSeen;
  path?: readonly AtomSeen[];
  inside?: Inside;
  stacked?: boolean;
  note?: string;
  preview?: InspectorPreview;
  hideOpen?: boolean;
  hideTitle?: boolean;
  hideAppsFailure?: boolean;
}) {
  // UX17: source and technical "More" start closed for each atom (keyed synchronously by atom.id).
  const [sourceFor, setSourceFor] = useState<string | null>(null);
  const source = sourceFor === atom.id;
  const showSource = (open: boolean) => setSourceFor(open ? atom.id : null);
  const [moreFor, setMoreFor] = useState<string | null>(null);
  const more = moreFor === atom.id;
  const showMore = (open: boolean) => setMoreFor(open ? atom.id : null);
  const [fullAtom, setFullAtom] = useState<AtomSeen | null>(null);
  const [apps, setApps] = useState<App[]>([]);
  const [appsFailure, setAppsFailure] = useState("");
  const [appsAttempt, setAppsAttempt] = useState(0);
  const [choosing, choose] = useState(false);
  const [failure, setFailure] = useState("");
  const [cut, setCut] = useState(true);
  const article = useRef<HTMLElement>(null);
  const shown = atom.doc !== undefined ? atom : fullAtom?.id === atom.id ? fullAtom : atom;
  const got = readable(shown);
  const path =
    givenPath !== undefined
      ? givenPath
      : way.value.at(-1)?.id === shown.id
        ? way.value
        : way.value.length > 0 && way.value.some(a => a.id === shown.id)
          ? way.value.slice(0, way.value.findIndex(a => a.id === shown.id) + 1)
          : way.value.length > 0 && shown.parent_id === way.value.at(-1)?.id
            ? [...way.value, shown]
            : [shown];
  const protectedUrn = protectedUrnOf(shown, path.at(-2));
  const protectedApp = protectedAppOf(shown, path.at(-2));
  const canOpenProtected = protectedApp !== null && canOpenProtectedApp(protectedApp);

  // Hydrate full atom on demand when Inspector receives a `?fields=light` row.
  useEffect(() => {
    if (!readable(atom) || atom.doc !== undefined || protectedUrn !== null) {
      setFullAtom(null);
      return;
    }
    let gone = false;
    void api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atom.id)}`, { passive: true }).then(res => {
      if (!gone && res.ok && res.data !== null) setFullAtom(res.data);
    });
    const unsub = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !(ev.atoms?.includes(atom.id) ?? false)) return;
      scheduleRefresh(`inspector-atom:${atom.id}`, async () => {
        if (gone) return;
        const res = await api<AtomSeen>(`/api/v1/atoms/${encodeURIComponent(atom.id)}`, { passive: true });
        if (!gone && res.ok && res.data !== null) setFullAtom(res.data);
      });
    });
    return () => {
      gone = true;
      unsub();
    };
  }, [atom.id, atom.doc !== undefined, atom.revision, atom.updated_at, atom.name, protectedUrn]);

  useEffect(() => {
    if (!got || protectedUrn !== null) {
      setApps([]);
      setAppsFailure("");
      return;
    }
    let gone = false;
    setAppsFailure("");
    void resolveAppsForAtom(shown).then(found => {
      if (gone) return;
      if (Array.isArray(found)) {
        setApps(found);
        setAppsFailure("");
      } else {
        setApps([]);
        setAppsFailure(found.failed);
      }
    });
    // LV6, LV7: refresh apps available for this atom passively on `apps` or `reset` notices.
    const unsub = onLiveNotice(ev => {
      if (ev.kind !== "reset" && !ev.apps && !(ev.atoms?.includes(shown.id) ?? false)) return;
      scheduleRefresh(`inspector-apps:${shown.id}`, async () => {
        if (gone) return;
        const found = await api<{ apps: App[] }>(`/api/v1/apps?for=${encodeURIComponent(shown.id)}`, { passive: true });
        if (gone || !found.ok || !found.data) return;
        setAppsFailure("");
        setApps(prev => (JSON.stringify(prev) === JSON.stringify(found.data!.apps) ? prev : found.data!.apps));
      });
    });
    return () => {
      gone = true;
      unsub();
    };
  }, [shown.id, shown.type, got, protectedUrn, appsAttempt]);
  // Close the "Open with" sheet if no other apps remain after a live update.
  useEffect(() => {
    if (choosing && apps.length <= 1) choose(false);
  }, [choosing, apps.length]);
  // MK1, MK2, MK8: what may be done to it, from its way (never calling `/can/` on non-changeable atoms).
  const canChange = changeable(path);
  const actions = useActions(shown, path, canChange);
  const heldPerms = useHeld(canChange ? shown.id : undefined, ["atom.edit", "atom.delete", "atom.share"]);
  const otherUserDir = path[0]?.urn === "userdirs" && path[1]?.type === DIRECTORY && path[1].id !== me.value?.directory;
  const permWords = !got
    ? null
    : protectedUrn !== null
      ? "Protected by avioos"
      : canChange
        ? permissionsSummary(heldPerms)
        : shown.id === me.value?.directory
          ? "Your folder"
          : otherUserDir
            ? "Can view only"
            : "Managed by avioos";
  // W7: never mount registry version probes on a listed-not-got atom.
  const regVersion = got ? registryVersionOf(shown, path) : null;
  // UX13: whether the top bar cuts the atom's name (re-measured on live rename too).
  const displayName = nameOf(shown);
  useLayoutEffect(() => {
    if (!stacked) return;
    const title = document.querySelector<HTMLElement>(".main .top-bar-title");
    const measure = () => setCut(title === null || title.scrollWidth > title.clientWidth + 0.5);
    measure();
    if (title === null) return;
    const watching = new ResizeObserver(measure);
    watching.observe(title);
    return () => watching.disconnect();
  }, [stacked, shown.id, displayName]);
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
  const open = async (app: App) => {
    const res = await openIn(app, shown);
    setFailure(res.kind === "failed" ? res.message : "");
  };
  const [first, ...others] = apps;
  // LV6: recover focus if a focused Inspector control (Inside, Open in, Open with) disappears live.
  const controlIds = [
    ...(inside ? ["inspector:inside"] : []),
    ...(!hideOpen && (first || canOpenProtected) ? ["inspector:open"] : []),
    ...(others.length > 0 ? ["inspector:others"] : []),
  ];
  useListFocus(article, controlIds, focusViewTitle);
  const isFileAtom = shown.type === "atom.file" || shown.type.startsWith("atom.file.");
  // Omit kernel keys and raw file `text` body from Content fields so the info panel stays crisp.
  const fields = Object.entries(shown.doc ?? {}).filter(([key]) => !KERNEL_DOC_KEYS.has(key) && !(isFileAtom && key === "text"));
  const configEntries = shown.config && typeof shown.config === "object" ? Object.entries(shown.config) : [];
  // LV6, MK13: keep source string stable when `doc` did not change, escaping BiDi/controls/Unicode-Tags/line-separators for safe rendering.
  const sourceText = useMemo(
    () => (shown.doc !== undefined ? escapeWireJson(JSON.stringify(shown.doc, null, 2)).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029") : ""),
    [shown.doc],
  );
  // Two apps of one name are told apart by their scope and version.
  const shared = (app: App) => apps.filter(other => other.name === app.name).length > 1;
  const folder = isFolder(shown);
  const owner = got ? ownerOf(path) : null;
  const updatedBy = got && shown.updated_at ? actorParts(shown.updated_by, shown.updated_via) : null;
  const createdBy = got && shown.created_at ? actorParts(shown.created_by, shown.created_via) : null;
  const head = (
    <header class="inspector-head">
      {preview ? (
        <div class="inspector-preview-icon" aria-hidden="true">
          <AtomKindIcon kind={iconKindOf(shown, preview.parent)} large />
        </div>
      ) : null}
      <h2 class="inspector-name">
        <bdi dir="auto">{plainShown(displayName)}</bdi>
      </h2>
    </header>
  );
  const insideRow = inside ? (
    <KeyValue
      look="rows"
      class="about"
      entries={[
        {
          key: "inside",
          inside: true,
          valueId: "inside-said",
          labelContent: (
            <button type="button" class="inside-open" data-live-id="inspector:inside" onClick={inside.open} aria-describedby="inside-said">
              Inside
            </button>
          ),
          value: (
            <>
              <span>{inside.said}</span>
              <Chevron />
            </>
          ),
        },
      ]}
    />
  ) : null;
  const openShown = canOpenProtected ? (
    <div class="inspector-open">
      <Button liveId="inspector:open" onClick={() => openProtectedApp(protectedApp, !columns.value)}>
        {protectedOpenLabel(protectedApp)}
      </Button>
    </div>
  ) : preview && !folder && got ? (
    <div class="inspector-open inspector-preview-actions">
      <Button liveId="inspector:open" onClick={preview.onOpen}>
        Open
      </Button>
      {preview.onReadInExplorer ? (
        <Button kind="plain" onClick={preview.onReadInExplorer}>
          <span>Read in Explorer</span>
          {preview.showSpaceHint ? (
            <kbd class="key-hint" aria-hidden="true">
              Space
            </kbd>
          ) : null}
        </Button>
      ) : null}
      {others.length > 0 ? (
        <Button liveId="inspector:others" kind="plain" onClick={() => choose(true)}>
          Open with…
        </Button>
      ) : null}
    </div>
  ) : !hideOpen && first ? (
    <div class="inspector-open">
      <Button liveId="inspector:open" onClick={() => void open(first)}>{`Open in ${asWords(first.name)}`}</Button>
      {others.length > 0 ? (
        <Button liveId="inspector:others" kind="plain" onClick={() => choose(true)}>
          Open with…
        </Button>
      ) : null}
    </div>
  ) : hideOpen && others.length > 0 ? (
    <div class="inspector-open">
      <Button liveId="inspector:others" kind="plain" onClick={() => choose(true)}>
        Open with…
      </Button>
    </div>
  ) : null;
  const protectedNote =
    protectedUrn !== null && !canOpenProtected ? (
      <div class="protected-note" role="status">
        <VaultIcon plain />
        <span>Protected by avioos</span>
      </div>
    ) : null;
  const contentHeadingId = `inspector-content-${shown.id}`;
  const infoHeadingId = `inspector-info-${shown.id}`;
  return (
    <article class="inspector" ref={article}>
      {/* Kept for readers of the screen, it takes no room where it is not drawn. */}
      {stacked && !cut ? (
        <h2 class="inspector-name visually-hidden">
          <bdi dir="auto">{plainShown(displayName)}</bdi>
        </h2>
      ) : null}
      {/* UX20: beside the columns, the inspector's name and its Open stay at the top of its pane as its fields scroll. */}
      {stacked ? (
        <>
          {!hideTitle && cut ? head : null}
          {insideRow}
          {openShown}
        </>
      ) : hideTitle ? (
        openShown
      ) : (
        <div class="inspector-top">
          {head}
          {openShown}
        </div>
      )}
      {note ? (
        <p class="inspector-note" role="status">
          {note}
        </p>
      ) : null}
      {failure ? <Banner tone="failure">{failure}</Banner> : null}
      {!hideAppsFailure && appsFailure ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => setAppsAttempt(n => n + 1) }}>
          {appsFailure}
        </Banner>
      ) : null}
      {protectedNote}
      {actions.group}
      {regVersion !== null ? <LazyVersionRuns scope={regVersion.scope} entry={regVersion.entry} version={shown} /> : null}
      {/* FL1, UX17: Content section only when user doc/config fields exist (never raw file text or bare Show source). */}
      {got && shown.doc !== undefined && (fields.length > 0 || configEntries.length > 0) ? (
        <Section id={contentHeadingId} title="Content">
          <KeyValue
            look="rows"
            class="content"
            labelledBy={contentHeadingId}
            entries={[
              ...fields.map(([key, value]) => ({
                key: `f:${key}`,
                labelContent: <bdi dir="auto">{plainShown(asWords(key))}</bdi>,
                quiet: typeof value === "object" && value !== null && !plainList(value),
                value: <bdi dir="auto">{shownValue(value)}</bdi>,
              })),
              configEntries.length > 0 ? { key: "s:config", label: "Config", quiet: true, value: <>{shownValue(shown.config)}</> } : null,
            ]}
          />
        </Section>
      ) : null}
      {/* FL1, UX10, UX14, AG12: Info section — read-only kernel & audit metadata, human essentials first, technical details last in quieter colour. */}
      <Section id={infoHeadingId} title="Info">
        <KeyValue
          look="rows"
          class="info"
          labelledBy={infoHeadingId}
          entries={[
            { key: "kind", label: "Kind", value: <>{kindLabelOf(shown, path.at(-2))}</> },
            {
              key: "path",
              label: "Path",
              value: (
                <>
                  {path.map((step, i) => (
                    <>
                      {i > 0 ? " › " : null}
                      <bdi dir="auto">{plainShown(nameOf(step))}</bdi>
                    </>
                  ))}
                </>
              ),
            },
            got && shown.updated_at ? { key: "changed", label: "Changed", value: <>{saidWhenFully(shown.updated_at)}</> } : null,
            updatedBy !== null
              ? {
                  key: "updatedBy",
                  label: "Updated by",
                  value: (
                    <>
                      <bdi dir="auto">{plainShown(updatedBy.who)}</bdi>
                      {updatedBy.agent ? " · by an agent" : null}
                    </>
                  ),
                }
              : null,
            owner !== null ? { key: "owner", label: "Owner", value: <bdi dir="auto">{plainShown(owner)}</bdi> } : null,
            permWords !== null ? { key: "permissions", label: "Permissions", value: <>{permWords}</> } : null,
          ]}
        />
      </Section>
      {/* Technical & provenance details kept under a closed "More" disclosure at the end of the panel. */}
      <div class="inspector-more-part">
        <Button kind="quiet" expanded={more} onClick={() => showMore(!more)}>
          {more ? "Less" : "More"}
        </Button>
        {more ? (
          <KeyValue
            look="rows"
            class="info-more"
            entries={[
              got && shown.created_at ? { key: "created", label: "Created", value: <>{saidWhenFully(shown.created_at)}</> } : null,
              createdBy !== null
                ? {
                    key: "createdBy",
                    label: "Created by",
                    value: (
                      <>
                        <bdi dir="auto">{plainShown(createdBy.who)}</bdi>
                        {createdBy.agent ? " · by an agent" : null}
                      </>
                    ),
                  }
                : null,
              got ? { key: "id", label: "ID", quiet: true, value: <>{shown.id}</> } : null,
              // UX10, MK13: raw type name in quieter colour, sanitized and BiDi-isolated.
              { key: "type", label: "Type", quiet: true, value: <bdi dir="auto">{plainShown(shown.type)}</bdi> },
              got && shown.revision !== undefined ? { key: "revision", label: "Revision", quiet: true, value: <>{String(shown.revision)}</> } : null,
            ]}
          />
        ) : null}
        {/* Technical folder source lives under "More" alongside ID, Type, and Revision. */}
        {more && folder && got && shown.doc !== undefined ? (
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
        ) : null}
      </div>
      {actions.danger}
      {/* UX17: Show source last without a Content heading on non-file documents; omitted for files and moved under More for folders. */}
      {!folder && got && shown.doc !== undefined && !isFileAtom ? (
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
      ) : null}
      {actions.sheets}
      {choosing ? (
        <Sheet title="Open with" cancel="Cancel" onClose={() => choose(false)}>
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
