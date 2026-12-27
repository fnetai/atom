// Shared List-Detail view used by You, Settings, Waiting, Activity (Runs, Triggers, Agents), Sites, and Vault.
// - Desktop & tablet (`sideBar.value`): left entries (400 px / 320 px portrait tablet) beside
//   left-aligned detail (max 720 px, identical left edge on every entry). First entry opens when none named.
// - Phone (`!sideBar.value`): entries as a list; opening an entry pushes a detail step with Back at top left.
// - Keyboard: ArrowUp/ArrowDown move through entries, Enter/ArrowRight move into detail title,
//   ArrowLeft/Escape return to entries; reload & Back focus follows the place-focus rule.

import type { ComponentChildren, RefObject } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { canApplyLateFocus, isEditableTarget } from "../late-focus";
import { openFind, pendingFocusListDetail } from "../state";
import { Banner, Chevron, LiveBanner, Pane, Section, TopBar, Waiting } from "./components";
import { sideBar } from "./layout";
import { ListSplit } from "./split";

export interface ListDetailEntry<K extends string> {
  id: K;
  /** Stable id exposed as `data-live-id` for live focus recovery (defaults to `id`). */
  liveId?: string;
  /** Optional leading icon; omitted cleanly when undefined. */
  icon?: ComponentChildren;
  /** Plain-text title for `aria-label`, default `TopBar`, and fallback heading. */
  title: string;
  /** Optional rich/BiDi-isolated title rendered inside rows and detail headings. */
  titleContent?: ComponentChildren;
  /** Optional unclamped title rendered inside detail headings when row clamping differs. */
  detailTitleContent?: ComponentChildren;
  /** One state-now line (never what the entry is for). While `loading`, height is kept so nothing jumps. */
  stateLine?: ComponentChildren;
  loading?: boolean;
  failed?: boolean;
  onRetry?: () => void;
  /** Short scope, status, or metadata badge shown beside the title. */
  scope?: ComponentChildren;
  /** One sentence explaining the idea to somebody new to avioos (shown below the title when `renderHead` is not used). */
  sentence?: string;
  /** Optional extra class added to the row button (e.g. `"ask-row"` for 2-line headline clamping). */
  rowClass?: string;
  /** Optional collapsible child entries for grouped rows (e.g. >3 requests from one agent). */
  children?: readonly ListDetailEntry<K>[];
  expanded?: boolean;
  onToggle?: () => void;
  /** Optional trailing action button rendered as a sibling beside the group toggle (never nested inside `<button>`). */
  trailingAction?: ComponentChildren;
  /** Accessible label for the child `<ul>` of a group entry. */
  groupLabel?: string;
  renderDetail: () => ComponentChildren;
}

export interface ListDetailSection<K extends string> {
  id: string;
  title?: string;
  entries: readonly ListDetailEntry<K>[];
}

interface NavRow<K extends string> {
  entry: ListDetailEntry<K>;
  isGroup: boolean;
  parentGroupId?: K;
}

function collectNavAndSelectable<K extends string>(
  topEntries: readonly ListDetailEntry<K>[],
): { navRows: NavRow<K>[]; selectable: ListDetailEntry<K>[]; parentOf: Map<K, K> } {
  const navRows: NavRow<K>[] = [];
  const selectable: ListDetailEntry<K>[] = [];
  const parentOf = new Map<K, K>();
  for (const entry of topEntries) {
    if (entry.children !== undefined) {
      navRows.push({ entry, isGroup: true });
      for (const child of entry.children) {
        parentOf.set(child.id, entry.id);
        selectable.push(child);
        if (entry.expanded) navRows.push({ entry: child, isGroup: false, parentGroupId: entry.id });
      }
    } else {
      navRows.push({ entry, isGroup: false });
      selectable.push(entry);
    }
  }
  return { navRows, selectable, parentOf };
}

export function ListDetail<K extends string>({
  placeId,
  placeTitle,
  entries = [],
  sections,
  listBar,
  listFooter,
  listEmpty,
  empty,
  wholeState,
  activeEntry,
  renderHead,
  selectedId,
  onSelect,
  onBackToList,
  phoneRootBack,
  phoneFooter,
  phoneDetailTopBar,
  phoneTitleInBody = false,
  topBar,
  topBarTitle,
  topBarActions,
  noLiveBanner = false,
  topBanner,
  listPaneRef,
  detailPaneRef,
  listPaneClass,
  detailPaneClass,
  splitClass,
  nameLines,
  printList,
  deferFocus = false,
  autoSelectFirst = true,
  detailEmpty,
}: {
  placeId: string;
  placeTitle: string;
  entries?: readonly ListDetailEntry<K>[];
  sections?: readonly ListDetailSection<K>[];
  listBar?: ComponentChildren;
  listFooter?: ComponentChildren;
  /** Shown inside the list pane when the list is empty while a detail item is open. */
  listEmpty?: ComponentChildren;
  /** Whole-pane empty view spanning both panes when the list is empty and no detail item is open. */
  empty?: ComponentChildren;
  /** Whole-pane loading/failed/denied state spanning both panes when no detail item is open. */
  wholeState?: ComponentChildren;
  /** Detail entry for a deep link whose id is not present in the currently loaded page. */
  activeEntry?: ListDetailEntry<K> | null;
  renderHead?: (entry: ListDetailEntry<K>) => ComponentChildren;
  selectedId: K | null;
  onSelect: (id: K, replace?: boolean) => void;
  onBackToList: () => void;
  phoneRootBack?: { label: string; onClick: () => void };
  phoneFooter?: ComponentChildren;
  phoneDetailTopBar?: (entry: ListDetailEntry<K>) => ComponentChildren | null;
  /** When true, phone detail renders `h1.ld-detail-title` inside the pane body (paired with a quiet TopBar). */
  phoneTitleInBody?: boolean;
  /** Custom TopBar node, or `null` when the parent draws its own sticky header above `ListDetail`. */
  topBar?: ComponentChildren | null;
  /** Custom title/Crumbs for the default wide TopBar. */
  topBarTitle?: ComponentChildren;
  /** Action button(s) for the default TopBar. */
  topBarActions?: ComponentChildren;
  /** Set true when the parent already renders `<LiveBanner />` above `ListDetail`. */
  noLiveBanner?: boolean;
  topBanner?: ComponentChildren;
  listPaneRef?: RefObject<HTMLDivElement | null>;
  detailPaneRef?: RefObject<HTMLDivElement | null>;
  listPaneClass?: string;
  detailPaneClass?: string;
  splitClass?: string;
  nameLines?: number;
  printList?: boolean;
  /** When true, an entry named in the URL is still resolving; hold focus recovery and fallback until loaded. */
  deferFocus?: boolean;
  /** When false, desktop split keeps the detail pane empty until the user explicitly chooses an entry. */
  autoSelectFirst?: boolean;
  /** Shown inside the desktop detail pane when `autoSelectFirst` is false and no entry is selected. */
  detailEmpty?: ComponentChildren;
}) {
  const wide = sideBar.value;
  // Avoid colliding with components.css `.waiting` spinner styles when placeId is "waiting".
  const placeClass = placeId === "waiting" ? "waiting-place" : placeId;
  const listRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const detailTitleRef = useRef<HTMLHeadingElement>(null);

  const flatEntries: readonly ListDetailEntry<K>[] = sections !== undefined ? sections.flatMap(s => s.entries) : entries;
  const { navRows, selectable, parentOf } = collectNavAndSelectable(flatEntries);

  const active: ListDetailEntry<K> | null =
    selectedId !== null
      ? (selectable.find(e => e.id === selectedId) ??
        (activeEntry !== undefined && activeEntry !== null && activeEntry.id === selectedId
          ? activeEntry
          : deferFocus || !autoSelectFirst
            ? null
            : wide
              ? (selectable[0] ?? null)
              : null))
      : wide && autoSelectFirst
        ? (selectable[0] ?? null)
        : null;

  const activeId = active?.id ?? null;
  const activeInNav = activeId !== null && navRows.some(r => !r.isGroup && r.entry.id === activeId);
  const navIndexById = new Map<K, number>();
  navRows.forEach((r, idx) => navIndexById.set(r.entry.id, idx));

  // Reload & Back focus recovery using the shared late-focus rule (PA7, UX4).
  const wantFocus = pendingFocusListDetail.value;
  useEffect(() => {
    if (!wide || !wantFocus || deferFocus || activeId === null) return;
    pendingFocusListDetail.value = false;
    if (
      !canApplyLateFocus({
        blocked: el => detailRef.current?.contains(el) === true,
        allowed: el =>
          (listRef.current?.contains(el) ?? false) || el.classList.contains("top-bar-title"),
      })
    ) {
      return;
    }
    const targetId = activeInNav ? activeId : (parentOf.get(activeId) ?? navRows[0]?.entry.id ?? null);
    if (targetId === null) return;
    const btn = listRef.current?.querySelector<HTMLButtonElement>(`.ld-entry[data-entry-id="${CSS.escape(targetId)}"]`);
    btn?.focus({ preventScroll: true });
  }, [wide, wantFocus, deferFocus, activeId, activeInNav]);

  // Phone detail Escape shortcut -> Back to list (when no dialog, modifier key, or text field is active).
  useEffect(() => {
    if (wide || active === null) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
      if (document.querySelector("dialog[open]") !== null) return;
      if (isEditableTarget(ev.target)) return;
      ev.preventDefault();
      onBackToList();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wide, active, onBackToList]);

  const focusEntry = (id: K) => {
    setTimeout(() => {
      const btn = listRef.current?.querySelector<HTMLButtonElement>(`[data-entry-id="${CSS.escape(id)}"]`);
      btn?.focus();
    });
  };

  const focusDetail = () => {
    detailTitleRef.current?.focus({ preventScroll: true });
  };

  const onListKeyDown = (ev: KeyboardEvent, index: number) => {
    if (navRows.length === 0) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const next = navRows[Math.min(navRows.length - 1, index + 1)]!;
      if (wide && !next.isGroup && next.entry.id !== activeId) onSelect(next.entry.id, true);
      focusEntry(next.entry.id);
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const prev = navRows[Math.max(0, index - 1)]!;
      if (wide && !prev.isGroup && prev.entry.id !== activeId) onSelect(prev.entry.id, true);
      focusEntry(prev.entry.id);
      return;
    }
    if (ev.key === "Home") {
      ev.preventDefault();
      const first = navRows[0]!;
      if (wide && !first.isGroup && first.entry.id !== activeId) onSelect(first.entry.id, true);
      focusEntry(first.entry.id);
      return;
    }
    if (ev.key === "End") {
      ev.preventDefault();
      const last = navRows[navRows.length - 1]!;
      if (wide && !last.isGroup && last.entry.id !== activeId) onSelect(last.entry.id, true);
      focusEntry(last.entry.id);
      return;
    }
    if (ev.key === "ArrowRight" || ev.key === "Enter") {
      ev.preventDefault();
      const chosen = navRows[index]!;
      if (chosen.isGroup) {
        chosen.entry.onToggle?.();
        return;
      }
      if (wide) {
        if (chosen.entry.id !== activeId) onSelect(chosen.entry.id, false);
        setTimeout(() => focusDetail());
      } else {
        onSelect(chosen.entry.id, false);
      }
    }
  };

  const onDetailKeyDown = (ev: KeyboardEvent) => {
    if (!wide || activeId === null) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key !== "Escape" && ev.key !== "ArrowLeft") return;
    if (document.querySelector("dialog[open]") !== null) return;
    if (isEditableTarget(ev.target)) return;
    ev.preventDefault();
    const backId = activeInNav ? activeId : (parentOf.get(activeId) ?? navRows[0]?.entry.id ?? null);
    if (backId !== null) focusEntry(backId);
  };

  const defaultTopBar =
    topBar === null ? null : topBar !== undefined ? (
      topBar
    ) : wide ? (
      <TopBar title={topBarTitle ?? placeTitle} actions={topBarActions} lead />
    ) : (
      <TopBar title={placeTitle} back={phoneRootBack} actions={topBarActions} search={openFind} />
    );

  // Whole-pane loading, failed, denied, or empty state spanning both panes when nothing is active.
  if (active === null && !deferFocus && (wholeState !== undefined || (flatEntries.length === 0 && empty !== undefined))) {
    return (
      <>
        {defaultTopBar}
        {noLiveBanner ? null : <LiveBanner />}
        <Pane id={placeId} label={placeTitle} main print class={`${placeClass} ld-whole-pane`}>
          {topBanner}
          {wholeState ?? empty}
        </Pane>
      </>
    );
  }

  // Phone: pushed detail step
  if (!wide && active !== null) {
    const detailBar =
      phoneDetailTopBar !== undefined ? (
        phoneDetailTopBar(active)
      ) : (
        <TopBar
          title={phoneTitleInBody ? "" : (active.titleContent ?? active.title)}
          heading={!phoneTitleInBody}
          quiet={phoneTitleInBody}
          back={{ label: placeTitle, onClick: onBackToList }}
          search={openFind}
        />
      );
    return (
      <>
        {detailBar}
        {noLiveBanner ? null : <LiveBanner />}
        <Pane
          id={`${placeId}-${active.id}`}
          label={active.title}
          main
          print
          class={`${placeClass} ld-phone-detail-pane${detailPaneClass ? ` ${detailPaneClass}` : ""}`}
          paneRef={detailPaneRef}
        >
          <div class="ld-detail-inner" data-ld-detail={active.id} ref={detailRef}>
            {topBanner}
            {phoneTitleInBody ? (
              <div class="ld-detail-head">
                <div class="ld-detail-title-row">
                  <h1 class="ld-detail-title" tabIndex={-1} ref={detailTitleRef}>
                    {active.detailTitleContent ?? active.titleContent ?? active.title}
                  </h1>
                  {renderHead === undefined && active.scope ? <span class="ld-detail-scope">{active.scope}</span> : null}
                </div>
                {renderHead !== undefined ? (
                  renderHead(active)
                ) : active.sentence !== undefined ? (
                  <p class="ld-detail-sentence">{active.sentence}</p>
                ) : null}
              </div>
            ) : renderHead !== undefined ? (
              renderHead(active)
            ) : (
              <>
                {active.scope ? <span class="ld-detail-scope">{active.scope}</span> : null}
                {active.sentence !== undefined ? <p class="ld-detail-sentence">{active.sentence}</p> : null}
              </>
            )}
            {active.failed ? (
              <Banner tone="failure" action={active.onRetry ? { label: "Try again", onClick: active.onRetry } : undefined}>
                Could not load.
              </Banner>
            ) : (
              active.renderDetail()
            )}
          </div>
        </Pane>
      </>
    );
  }

  // While a conditional or deep-linked entry named in the URL is still resolving, hold a calm Waiting surface.
  if (deferFocus && active === null) {
    return (
      <>
        {defaultTopBar}
        {noLiveBanner ? null : <LiveBanner />}
        <Pane id={placeId} label={placeTitle} main print class={`${placeClass} ld-whole-pane`}>
          <Waiting />
        </Pane>
      </>
    );
  }

  const renderRowBody = (entry: ListDetailEntry<K>) => (
    <>
      {entry.icon !== undefined ? <span class="ld-entry-icon">{entry.icon}</span> : null}
      <span class="ld-entry-text">
        <span class="ld-entry-head">
          <span class="ld-entry-title">{entry.titleContent ?? entry.title}</span>
          {entry.scope ? <span class="ld-entry-scope">{entry.scope}</span> : null}
        </span>
        {entry.stateLine !== undefined || entry.loading || entry.failed ? (
          <span class={entry.failed ? "ld-entry-state failed" : "ld-entry-state"}>
            {entry.failed ? "Could not load" : entry.loading ? "\u00A0" : entry.stateLine || "\u00A0"}
          </span>
        ) : null}
      </span>
    </>
  );

  const renderPhoneEntry = (entry: ListDetailEntry<K>): ComponentChildren => {
    const idx = navIndexById.get(entry.id) ?? 0;
    const isGroup = entry.children !== undefined;
    const rowCls = `ld-phone-row${entry.rowClass ? ` ${entry.rowClass}` : ""}`;
    if (isGroup) {
      return (
        <li class="ld-phone-item ld-group-item" key={entry.id}>
          <div class="ld-group-bar">
            <button
              type="button"
              class={rowCls}
              data-entry-id={entry.id}
              data-live-id={entry.liveId ?? entry.id}
              aria-expanded={entry.expanded ? "true" : "false"}
              onClick={() => entry.onToggle?.()}
              onKeyDown={ev => onListKeyDown(ev, idx)}
            >
              {renderRowBody(entry)}
            </button>
            {entry.trailingAction ? <div class="ld-group-action">{entry.trailingAction}</div> : null}
          </div>
          {entry.expanded ? (
            <ul class="ld-phone-group ld-group-children" aria-label={entry.groupLabel ?? entry.title}>
              {entry.children!.map(child => renderPhoneEntry(child))}
            </ul>
          ) : null}
        </li>
      );
    }
    return (
      <li class="ld-phone-item" key={entry.id}>
        <button
          type="button"
          class={rowCls}
          data-entry-id={entry.id}
          data-live-id={entry.liveId ?? entry.id}
          onClick={() => onSelect(entry.id, false)}
          onKeyDown={ev => onListKeyDown(ev, idx)}
        >
          {renderRowBody(entry)}
          <Chevron />
        </button>
      </li>
    );
  };

  // Phone: entries list
  if (!wide) {
    return (
      <>
        {defaultTopBar}
        {noLiveBanner ? null : <LiveBanner />}
        <Pane
          id={placeId}
          label={placeTitle}
          main
          print
          class={`${placeClass} ld-phone-list-pane${listPaneClass ? ` ${listPaneClass}` : ""}`}
          paneRef={listPaneRef}
        >
          {topBanner}
          {listBar !== undefined ? <div class="ld-list-bar">{listBar}</div> : null}
          {flatEntries.length === 0 && listEmpty !== undefined ? (
            listEmpty
          ) : sections !== undefined ? (
            <div class="ld-sections" ref={el => { listRef.current = el; }}>
              {sections.map(section => (
                section.title ? (
                  <Section key={section.id} id={`${placeId}-sec-${section.id}`} title={section.title}>
                    <ul class="ld-phone-group" aria-label={section.title}>
                      {section.entries.map(entry => renderPhoneEntry(entry))}
                    </ul>
                  </Section>
                ) : (
                  <section class="ld-list-section" key={section.id}>
                    <ul class="ld-phone-group" aria-label={placeTitle}>
                      {section.entries.map(entry => renderPhoneEntry(entry))}
                    </ul>
                  </section>
                )
              ))}
              {phoneFooter ? <ul class="ld-phone-group">{phoneFooter}</ul> : null}
            </div>
          ) : (
            <ul class="ld-phone-group" aria-label={placeTitle} ref={el => { listRef.current = el; }}>
              {flatEntries.map(entry => renderPhoneEntry(entry))}
              {phoneFooter}
            </ul>
          )}
          {listFooter !== undefined ? <div class="ld-list-footer">{listFooter}</div> : null}
        </Pane>
      </>
    );
  }

  const renderDesktopEntry = (entry: ListDetailEntry<K>): ComponentChildren => {
    const idx = navIndexById.get(entry.id) ?? 0;
    const isGroup = entry.children !== undefined;
    const isCurrent = !isGroup && entry.id === activeId;
    const isTabStop = activeInNav ? isCurrent : idx === 0;
    const rowCls = `ld-entry${entry.rowClass ? ` ${entry.rowClass}` : ""}`;
    if (isGroup) {
      return (
        <li class="ld-group-item" key={entry.id}>
          <div class="ld-group-bar">
            <button
              type="button"
              class={`${rowCls} ld-group-toggle`}
              data-entry-id={entry.id}
              data-live-id={entry.liveId ?? entry.id}
              aria-expanded={entry.expanded ? "true" : "false"}
              tabIndex={isTabStop ? 0 : -1}
              onClick={() => entry.onToggle?.()}
              onKeyDown={ev => onListKeyDown(ev, idx)}
            >
              {renderRowBody(entry)}
            </button>
            {entry.trailingAction ? <div class="ld-group-action">{entry.trailingAction}</div> : null}
          </div>
          {entry.expanded ? (
            <ul class="ld-list ld-group-children" aria-label={entry.groupLabel ?? entry.title}>
              {entry.children!.map(child => renderDesktopEntry(child))}
            </ul>
          ) : null}
        </li>
      );
    }
    return (
      <li key={entry.id}>
        <button
          type="button"
          class={rowCls}
          data-entry-id={entry.id}
          data-live-id={entry.liveId ?? entry.id}
          aria-current={isCurrent ? "page" : undefined}
          tabIndex={isTabStop ? 0 : -1}
          onClick={() => onSelect(entry.id, false)}
          onKeyDown={ev => onListKeyDown(ev, idx)}
        >
          {renderRowBody(entry)}
        </button>
      </li>
    );
  };

  const shouldPrintList = printList ?? active === null;

  // Desktop & tablet: split list (400 px / 320 px portrait tablet) beside detail (max 720 px, fixed left edge)
  return (
    <>
      {defaultTopBar}
      {noLiveBanner ? null : <LiveBanner />}
      <ListSplit
        own="var(--ld-list-own)"
        controlsId={`${placeId}-list`}
        class={`${placeClass} ld-split${splitClass ? ` ${splitClass}` : ""}`}
        dataLdPlace={placeId}
        print={shouldPrintList}
        measureSelector=".ld-entry"
        nameSelector=".ld-entry-title"
        nameLines={nameLines}
        pane={
          <Pane
            id={`${placeId}-list`}
            label={`${placeTitle} entries`}
            main={active === null}
            print={shouldPrintList}
            class={`ld-list-pane${listPaneClass ? ` ${listPaneClass}` : ""}`}
            paneRef={listPaneRef}
          >
            {listBar !== undefined ? <div class="ld-list-bar">{listBar}</div> : null}
            {flatEntries.length === 0 && listEmpty !== undefined ? (
              listEmpty
            ) : sections !== undefined ? (
              <div class="ld-sections" ref={el => { listRef.current = el; }}>
                {sections.map(section => (
                  section.title ? (
                    <Section key={section.id} id={`${placeId}-sec-${section.id}`} title={section.title}>
                      <ul class="ld-list" aria-label={section.title}>
                        {section.entries.map(entry => renderDesktopEntry(entry))}
                      </ul>
                    </Section>
                  ) : (
                    <section class="ld-list-section" key={section.id}>
                      <ul class="ld-list" aria-label={placeTitle}>
                        {section.entries.map(entry => renderDesktopEntry(entry))}
                      </ul>
                    </section>
                  )
                ))}
              </div>
            ) : (
              <ul class="ld-list" aria-label={placeTitle} ref={el => { listRef.current = el; }}>
                {flatEntries.map(entry => renderDesktopEntry(entry))}
              </ul>
            )}
            {listFooter !== undefined ? <div class="ld-list-footer">{listFooter}</div> : null}
          </Pane>
        }
      >
        <Pane
          id={`${placeId}-detail`}
          label={active?.title ?? placeTitle}
          main
          print={active !== null}
          class={`ld-detail-pane${detailPaneClass ? ` ${detailPaneClass}` : ""}`}
          paneRef={detailPaneRef}
        >
          {active !== null ? (
            <div class="ld-detail-inner" key={active.id} data-ld-detail={active.id} ref={detailRef} onKeyDown={onDetailKeyDown}>
              {topBanner}
              <div class="ld-detail-head">
                <div class="ld-detail-title-row">
                  <h2 class="ld-detail-title" tabIndex={-1} ref={detailTitleRef}>
                    {active.detailTitleContent ?? active.titleContent ?? active.title}
                  </h2>
                  {renderHead === undefined && active.scope ? <span class="ld-detail-scope">{active.scope}</span> : null}
                </div>
                {renderHead !== undefined ? (
                  renderHead(active)
                ) : active.sentence !== undefined ? (
                  <p class="ld-detail-sentence">{active.sentence}</p>
                ) : null}
              </div>
              {active.failed ? (
                <Banner tone="failure" action={active.onRetry ? { label: "Try again", onClick: active.onRetry } : undefined}>
                  Could not load.
                </Banner>
              ) : (
                active.renderDetail()
              )}
            </div>
          ) : detailEmpty !== undefined ? (
            <div class="ld-detail-inner" ref={detailRef}>
              {topBanner}
              {detailEmpty}
            </div>
          ) : null}
        </Pane>
      </ListSplit>
    </>
  );
}
