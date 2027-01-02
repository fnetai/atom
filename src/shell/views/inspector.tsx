// The inspector (UX10, UX13, UX14, UX17, MK8, FL1): sticky header + Open / Read in Explorer /
// Open with… + one "…" menu button for the row's actions, Content section (user doc/config fields,
// hiding raw file doc.text), Info section (Kind, Path, single-line Changed/by, Owner when not you,
// plain-word Permissions), closed "More" disclosure (Created/Created by, ID, Type, Revision, and
// Show source for every kind). Listed-not-got atoms (W7) show minimal Info alone.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { escapeWireJson } from "../../shared/shown";
import { inspectTextFormat } from "../../../apps/editor/io";
import { plainList, shownValue } from "../../../apps/editor/properties";
import { api } from "../api";
import { formatBytes } from "../bytes";
import { changeable, plainShown, useHeld } from "../changing";
import { VIEW_GONE } from "../common-words";
import { DIRECTORY, iconKindOf, isFolder, kindLabelOf, protectedAppOf, protectedUrnOf, readable } from "../kinds";
import { lazyPart } from "../lazy-part";
import { focusViewTitle, onLiveNotice, scheduleRefresh, useListFocus } from "../live";
import { changedByOf, personLabelOf } from "../changed-by";
import { nameOf } from "../names";
import { openIn, resolveAppsForAtom } from "../opening-load";
import { canOpenProtectedApp, openProtectedApp, protectedOpenLabel } from "../protected";
import { me, way, type App, type AtomSeen } from "../state";
import { MoreButton } from "../ui/action-menu";
import { Banner, Button, Chevron, List, Section, TITLE_WORDS } from "../ui/components";
import { Row } from "../ui/row";
import { AtomKindIcon, VaultIcon } from "../ui/icons";
import { KeyValue } from "../ui/key-value";
import keyValueCss from "../ui/key-value.css" with { type: "file" };
import noteLinkCss from "../ui/note-link.css" with { type: "file" };
import tagChipCss from "../ui/tag-chip.css" with { type: "file" };
import { columns } from "../ui/layout";
import { Sheet } from "../ui/sheet";
import { saidDate, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import type { InspectorLinksProps } from "./inspector-links";
import inspectorLinksCss from "./inspector-links.css" with { type: "file" };
import type { InspectorPropertiesProps } from "./inspector-properties";
import inspectorPropertiesCss from "./inspector-properties.css" with { type: "file" };
import vaultCss from "./vault.css" with { type: "file" };

/** UX13: where Atoms is a stack, what is inside a document, in words ("3 items"), and the way to its list. */
export interface Inside {
  said: string;
  open: () => void;
}

/** VT11: lazily loaded Flow runs & secrets panel for registry version atoms (`registry/@scope/entry/<version>`). */
const LazyVersionRuns = lazyPart<{ scope: string; entry: string; version: AtomSeen }>({
  load: () => import("./version-runs").then(m => m.VersionRuns),
  styles: [vaultCss],
});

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

/** FL1: formats a `ChangedBy` provenance entry for Inspector's `Changed` and `Created by` lines. */
function formatChangedBy(by: ReturnType<typeof changedByOf>): string {
  if (by.isYou) return "You";
  if (by.pending) return "…";
  if (by.infoAnAgent) return `${plainShown(by.infoName)}, an agent`;
  if (by.infoOwnersAgent) return `${plainShown(by.infoName)}'s agent`;
  return plainShown(by.infoName);
}

/** FL1: owner / directory context where known, comparing strictly by directory ID (never by display label). */
function ownerOf(path: readonly AtomSeen[]): { isYou: boolean; name: string } | null {
  const first = path[0];
  if (first === undefined) return null;
  const ownDir = me.value?.directory ?? null;
  if (ownDir !== null && first.id === ownDir) return { isYou: true, name: "You" };
  if (first.urn === "userdirs") {
    const dir = path[1];
    if (dir?.type === DIRECTORY) {
      if (ownDir !== null && dir.id === ownDir) return { isYou: true, name: "You" };
      const raw = nameOf(dir, true);
      return { isYou: false, name: raw === "Removed user" || raw === "Someone else" || raw === "…" ? raw : personLabelOf(raw) };
    }
  }
  return null;
}

/** Lazily loaded Markdown Properties section for Info (keeps `inspector.tsx` and Home lean). */
const LazyInspectorProperties = lazyPart<InspectorPropertiesProps>({
  load: () => import("./inspector-properties").then(m => m.InspectorProperties),
  styles: [keyValueCss, tagChipCss, noteLinkCss, inspectorPropertiesCss],
  waiting: null,
});

/** Lazily loaded Relations section mounted below "More" so controls above stay still when answers arrive. */
const LazyInspectorLinks = lazyPart<InspectorLinksProps>({
  load: () => import("./inspector-links").then(m => m.InspectorLinks),
  styles: [inspectorLinksCss],
  waiting: null,
});

const KERNEL_DOC_KEYS = new Set(["name", "type", "system"]);
const FILE_META_KEYS = new Set(["text", "size", "encoding", "content_type", "sha256", "parse_error", "frontmatter_error", "fields"]);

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
  const [supersedesState, setSupersedesState] = useState<{ atomId: string; map: ReadonlyMap<string, { id: string; name: string }> } | null>(null);
  const onSupersedesLinks = useCallback((id: string, map: ReadonlyMap<string, { id: string; name: string }>) => {
    setSupersedesState({ atomId: id, map });
  }, []);
  const [apps, setApps] = useState<App[]>([]);
  const [appsFailure, setAppsFailure] = useState("");
  const [appsGone, setAppsGone] = useState(false);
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
      setAppsGone(false);
      return;
    }
    let gone = false;
    setAppsFailure("");
    setAppsGone(false);
    void resolveAppsForAtom(shown).then(found => {
      if (gone) return;
      if (Array.isArray(found)) {
        setApps(found);
        setAppsFailure("");
        setAppsGone(false);
      } else if (found === "gone") {
        setApps([]);
        setAppsFailure("");
        setAppsGone(true);
      } else {
        setApps([]);
        setAppsGone(false);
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
        setAppsGone(false);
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
    const title = document.querySelector<HTMLElement>(`.main ${TITLE_WORDS}`);
    const measure = () => setCut(title === null || title.scrollWidth > title.clientWidth + 0.5);
    measure();
    if (title === null) return;
    const watching = new ResizeObserver(measure);
    watching.observe(title);
    return () => watching.disconnect();
  }, [stacked, shown.id, displayName]);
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
    ...(canChange ? ["inspector:actions"] : []),
  ];
  useListFocus(article, controlIds, focusViewTitle);
  const isFileAtom = shown.type === "atom.file" || shown.type.startsWith("atom.file.");
  const isMarkdownFile = shown.type === "atom.file.markdown";
  const rawDoc = shown.doc ?? {};
  const fileSize = isFileAtom && typeof rawDoc.size === "number" ? formatBytes(rawDoc.size) : null;
  const fileEncoding = isFileAtom && typeof rawDoc.encoding === "string" && rawDoc.encoding !== "" ? rawDoc.encoding : null;
  const fileContentType = isFileAtom && typeof rawDoc.content_type === "string" && rawDoc.content_type !== "" ? rawDoc.content_type : null;
  const fileSha256 = isFileAtom && typeof rawDoc.sha256 === "string" && rawDoc.sha256 !== "" ? rawDoc.sha256 : null;
  const fileTextFmt = isFileAtom && typeof rawDoc.text === "string" ? inspectTextFormat(rawDoc.text) : null;
  const fileLineEndings =
    fileTextFmt === null || fileTextFmt.lineEndings === "none"
      ? null
      : fileTextFmt.lineEndings === "crlf"
        ? "Windows (CRLF)"
        : fileTextFmt.lineEndings === "mixed"
          ? "Mixed (LF and CRLF)"
          : "Unix (LF)";
  const fileBom = fileTextFmt?.hasBom ? "UTF-8 BOM" : null;
  const fileParseError = isFileAtom && typeof rawDoc.parse_error === "string" && rawDoc.parse_error !== "" ? rawDoc.parse_error : null;
  const mdFrontmatterError =
    isMarkdownFile && typeof rawDoc.frontmatter_error === "string" && rawDoc.frontmatter_error.trim() !== ""
      ? rawDoc.frontmatter_error
      : null;
  const mdFields =
    isMarkdownFile && rawDoc.fields !== null && typeof rawDoc.fields === "object" && !Array.isArray(rawDoc.fields)
      ? (rawDoc.fields as Record<string, unknown>)
      : null;
  const showMdProperties =
    got && shown.doc !== undefined && isMarkdownFile && (mdFrontmatterError !== null || (mdFields !== null && Object.keys(mdFields).length > 0));
  // Omit kernel keys and file metadata/derived keys from Content so files show Properties/Info cleanly.
  const fields = Object.entries(rawDoc).filter(
    ([key]) => !KERNEL_DOC_KEYS.has(key) && !(isFileAtom && FILE_META_KEYS.has(key)),
  );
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
  const rawUpdatedBy = got && shown.updated_at ? changedByOf(shown.updated_by, shown.updated_via) : null;
  const changedLine =
    got && shown.updated_at
      ? rawUpdatedBy === null || rawUpdatedBy.isYou || (!rawUpdatedBy.pending && rawUpdatedBy.infoName === "")
        ? saidWhenFully(shown.updated_at)
        : rawUpdatedBy.pending
          ? `${saidWhenFully(shown.updated_at)}, …`
          : `${saidWhenFully(shown.updated_at)}, by ${formatChangedBy(rawUpdatedBy)}`
      : "";
  const rawCreatedBy = got && shown.created_at ? changedByOf(shown.created_by, shown.created_via) : null;
  const createdByLine =
    rawCreatedBy === null || (!rawCreatedBy.pending && !rawCreatedBy.isYou && rawCreatedBy.infoName === "")
      ? null
      : formatChangedBy(rawCreatedBy);
  const headDrawn = !hideTitle && (!stacked || cut);
  const actionsMenuBtn = canChange ? (
    <MoreButton
      variant="row"
      class="inspector-actions-btn"
      liveId="inspector:actions"
      label={`More actions for ${plainShown(displayName)}`}
      onClick={ev => {
        const el = ev.currentTarget as HTMLElement;
        void import("../atoms-actions").then(m =>
          m.openAtomMenu({ targets: [{ atom: shown, path }], anchor: { el }, returnFocus: el, hideInfo: true }),
        );
      }}
    />
  ) : null;
  const inlineActionsMenuBtn = headDrawn ? null : actionsMenuBtn;
  const head = (
    <header class="inspector-head">
      {preview ? (
        <div class="inspector-preview-icon" aria-hidden="true">
          <AtomKindIcon kind={iconKindOf(shown, preview.parent)} large />
        </div>
      ) : null}
      <div class="inspector-name-row">
        <h2 class="inspector-name">
          <bdi dir="auto">{plainShown(displayName)}</bdi>
        </h2>
        {actionsMenuBtn}
      </div>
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
      <Button kind="plain" liveId="inspector:open" onClick={() => openProtectedApp(protectedApp, !columns.value)}>
        {protectedOpenLabel(protectedApp)}
      </Button>
      {inlineActionsMenuBtn}
    </div>
  ) : preview && !folder && got ? (
    <div class="inspector-open inspector-preview-actions">
      <Button kind="plain" liveId="inspector:open" onClick={preview.onOpen}>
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
      {inlineActionsMenuBtn}
    </div>
  ) : !hideOpen && first ? (
    <div class="inspector-open">
      <Button kind="plain" liveId="inspector:open" onClick={() => void open(first)}>{`Open in ${asWords(first.name)}`}</Button>
      {others.length > 0 ? (
        <Button liveId="inspector:others" kind="plain" onClick={() => choose(true)}>
          Open with…
        </Button>
      ) : null}
      {inlineActionsMenuBtn}
    </div>
  ) : hideOpen && others.length > 0 ? (
    <div class="inspector-open">
      <Button liveId="inspector:others" kind="plain" onClick={() => choose(true)}>
        Open with…
      </Button>
      {inlineActionsMenuBtn}
    </div>
  ) : inlineActionsMenuBtn ? (
    <div class="inspector-open">{inlineActionsMenuBtn}</div>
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
      {!hideAppsFailure && appsGone ? (
        <Banner tone="info">{VIEW_GONE}</Banner>
      ) : !hideAppsFailure && appsFailure ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => { focusViewTitle(); setAppsAttempt(n => n + 1); } }}>
          {appsFailure}
        </Banner>
      ) : null}
      {protectedNote}
      {regVersion !== null ? <LazyVersionRuns scope={regVersion.scope} entry={regVersion.entry} version={shown} /> : null}
      {showMdProperties ? (
        <LazyInspectorProperties
          atomId={shown.id}
          rawText={typeof rawDoc.text === "string" ? rawDoc.text : ""}
          fields={mdFields}
          frontmatterError={mdFrontmatterError}
          canEdit={canChange && heldPerms["atom.edit"] === true}
          supersedesLinks={supersedesState?.atomId === shown.id ? supersedesState.map : undefined}
        />
      ) : null}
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
                value: <bdi dir="auto">{shownValue(value, { formatDate: saidDate, formatDateTime: saidWhenFully })}</bdi>,
              })),
              configEntries.length > 0 ? { key: "s:config", label: "Config", quiet: true, value: <>{shownValue(shown.config, { formatDate: saidDate, formatDateTime: saidWhenFully })}</> } : null,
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
            fileSize !== null ? { key: "size", label: "Size", value: <>{fileSize}</> } : null,
            fileParseError !== null
              ? { key: "parseError", label: "Parse error", value: <bdi dir="auto">{plainShown(fileParseError)}</bdi> }
              : null,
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
            changedLine !== "" ? { key: "changed", label: "Changed", value: <bdi dir="auto">{changedLine}</bdi> } : null,
            owner !== null && !owner.isYou ? { key: "owner", label: "Owner", value: <bdi dir="auto">{plainShown(owner.name)}</bdi> } : null,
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
              createdByLine !== null
                ? {
                    key: "createdBy",
                    label: "Created by",
                    value: <bdi dir="auto">{createdByLine}</bdi>,
                  }
                : null,
              got ? { key: "id", label: "ID", quiet: true, value: <>{shown.id}</> } : null,
              // UX10, MK13: raw type name in quieter colour, sanitized and BiDi-isolated.
              { key: "type", label: "Type", quiet: true, value: <bdi dir="auto">{plainShown(shown.type)}</bdi> },
              got && shown.revision !== undefined ? { key: "revision", label: "Revision", quiet: true, value: <>{String(shown.revision)}</> } : null,
              fileEncoding !== null ? { key: "encoding", label: "Encoding", quiet: true, value: <bdi dir="auto">{plainShown(fileEncoding)}</bdi> } : null,
              fileLineEndings !== null ? { key: "lineEndings", label: "Line endings", quiet: true, value: <>{fileLineEndings}</> } : null,
              fileBom !== null ? { key: "bom", label: "Byte order mark", quiet: true, value: <>{fileBom}</> } : null,
              fileContentType !== null
                ? { key: "contentType", label: "Content type", quiet: true, value: <bdi dir="auto">{plainShown(fileContentType)}</bdi> }
                : null,
              fileSha256 !== null ? { key: "sha256", label: "SHA-256", quiet: true, value: <bdi dir="auto">{plainShown(fileSha256)}</bdi> } : null,
            ]}
          />
        ) : null}
        {/* Technical source lives under "More" for every kind alongside ID, Type, and Revision. */}
        {more && got && shown.doc !== undefined ? (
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
      {got && protectedUrn === null ? <LazyInspectorLinks atomId={shown.id} onSupersedesLinks={onSupersedesLinks} /> : null}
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
