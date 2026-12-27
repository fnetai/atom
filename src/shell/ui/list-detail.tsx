// Part 6a: shared List-Detail view used by both You and Settings.
// - Desktop & tablet (`sideBar.value`): left entries (400 px / 320 px portrait tablet) beside
//   left-aligned detail (max 720 px, identical left edge on every entry). First entry opens when none named.
// - Phone (`!sideBar.value`): entries as a list; opening an entry pushes a detail step with Back at top left.
// - Keyboard: ArrowUp/ArrowDown move through entries, Enter/ArrowRight move into detail,
//   ArrowLeft/Escape return to entries; reload & Back focus follows Part 5a Atoms place-focus rule.

import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { openFind, pendingFocusListDetail } from "../state";
import { Banner, Chevron, LiveBanner, Pane, Section, TopBar, Waiting } from "./components";
import { sideBar } from "./layout";
import { ListSplit } from "./split";

export interface ListDetailEntry<K extends string> {
  id: K;
  icon: ComponentChildren;
  title: string;
  /** One state-now line (never what the entry is for). While `loading`, height is kept so nothing jumps. */
  stateLine: string;
  loading?: boolean;
  failed?: boolean;
  onRetry?: () => void;
  /** Settings scope label ("For you" or "For this avioos"). */
  scope?: "For you" | "For this avioos";
  /** One sentence explaining the idea to somebody new to avioos (shown at top of detail when `renderHead` is not used). */
  sentence?: string;
  renderDetail: () => ComponentChildren;
}

export interface ListDetailSection<K extends string> {
  id: string;
  title?: string;
  entries: readonly ListDetailEntry<K>[];
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function ListDetail<K extends string>({
  placeId,
  placeTitle,
  entries = [],
  sections,
  listBar,
  renderHead,
  selectedId,
  onSelect,
  onBackToList,
  phoneRootBack,
  phoneFooter,
  topBanner,
  deferFocus = false,
}: {
  placeId: string;
  placeTitle: string;
  entries?: readonly ListDetailEntry<K>[];
  sections?: readonly ListDetailSection<K>[];
  listBar?: ComponentChildren;
  renderHead?: (entry: ListDetailEntry<K>) => ComponentChildren;
  selectedId: K | null;
  onSelect: (id: K, replace?: boolean) => void;
  onBackToList: () => void;
  phoneRootBack?: { label: string; onClick: () => void };
  phoneFooter?: ComponentChildren;
  topBanner?: ComponentChildren;
  /** When true, an entry named in the URL is still resolving (e.g. conditional Notifications); hold focus recovery and phone fallback until loaded. */
  deferFocus?: boolean;
}) {
  const wide = sideBar.value;
  const listRef = useRef<HTMLElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const detailTitleRef = useRef<HTMLHeadingElement>(null);

  const flatEntries: readonly ListDetailEntry<K>[] = sections !== undefined ? sections.flatMap(s => s.entries) : entries;
  const active: ListDetailEntry<K> | null =
    selectedId !== null
      ? (flatEntries.find(e => e.id === selectedId) ?? (wide && !deferFocus ? (flatEntries[0] ?? null) : null))
      : wide
        ? (flatEntries[0] ?? null)
        : null;

  const activeId = active?.id ?? null;

  // Reload & Back focus recovery matching Part 5a Atoms place-focus rule.
  const wantFocus = pendingFocusListDetail.value;
  useEffect(() => {
    if (!wide || !wantFocus || deferFocus || activeId === null) return;
    pendingFocusListDetail.value = false;
    const focused = document.activeElement;
    if (
      detailRef.current?.contains(focused) ||
      (focused instanceof Element && focused.closest("dialog[open]") !== null) ||
      isEditableTarget(focused)
    ) {
      return;
    }
    const btn = listRef.current?.querySelector<HTMLButtonElement>(`.ld-entry[data-entry-id="${CSS.escape(activeId)}"]`);
    btn?.focus({ preventScroll: true });
  }, [wide, wantFocus, deferFocus, activeId]);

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
    const title = detailTitleRef.current;
    if (title !== null) {
      title.focus({ preventScroll: true });
      return;
    }
    const first = detailRef.current?.querySelector<HTMLElement>(
      "button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
    );
    first?.focus();
  };

  const onListKeyDown = (ev: KeyboardEvent, index: number) => {
    if (flatEntries.length === 0) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const nextIdx = Math.min(flatEntries.length - 1, index + 1);
      const next = flatEntries[nextIdx]!;
      if (wide) {
        if (next.id !== activeId) onSelect(next.id, true);
      }
      focusEntry(next.id);
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const prevIdx = Math.max(0, index - 1);
      const prev = flatEntries[prevIdx]!;
      if (wide) {
        if (prev.id !== activeId) onSelect(prev.id, true);
      }
      focusEntry(prev.id);
      return;
    }
    if (ev.key === "Home") {
      ev.preventDefault();
      const first = flatEntries[0]!;
      if (wide && first.id !== activeId) onSelect(first.id, true);
      focusEntry(first.id);
      return;
    }
    if (ev.key === "End") {
      ev.preventDefault();
      const last = flatEntries[flatEntries.length - 1]!;
      if (wide && last.id !== activeId) onSelect(last.id, true);
      focusEntry(last.id);
      return;
    }
    if (ev.key === "ArrowRight" || ev.key === "Enter") {
      ev.preventDefault();
      const chosen = flatEntries[index]!;
      if (wide) {
        if (chosen.id !== activeId) onSelect(chosen.id, false);
        setTimeout(() => focusDetail());
      } else {
        onSelect(chosen.id, false);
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
    focusEntry(activeId);
  };

  // Phone: pushed detail step
  if (!wide && active !== null) {
    return (
      <>
        <TopBar title={active.title} back={{ label: placeTitle, onClick: onBackToList }} search={openFind} />
        <LiveBanner />
        <Pane id={`${placeId}-${active.id}`} label={active.title} main print class={`${placeId} ld-phone-detail-pane`}>
          <div class="ld-detail-inner" data-ld-detail={active.id} ref={detailRef}>
            {topBanner}
            {renderHead !== undefined ? (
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

  // Phone: while a conditional entry named in the URL is still resolving, keep a calm Waiting surface so the list does not flash before pushing detail.
  if (!wide && deferFocus && active === null) {
    return (
      <>
        <TopBar title={placeTitle} back={phoneRootBack} search={openFind} />
        <LiveBanner />
        <Pane id={placeId} label={placeTitle} main print class={`${placeId} ld-phone-detail-pane`}>
          <Waiting />
        </Pane>
      </>
    );
  }

  const renderPhoneRow = (entry: ListDetailEntry<K>, idx: number) => (
    <li class="ld-phone-item" key={entry.id}>
      <button
        type="button"
        class="ld-phone-row"
        data-entry-id={entry.id}
        onClick={() => onSelect(entry.id, false)}
        onKeyDown={ev => onListKeyDown(ev, idx)}
      >
        <span class="ld-entry-icon">{entry.icon}</span>
        <span class="ld-entry-text">
          <span class="ld-entry-head">
            <span class="ld-entry-title">{entry.title}</span>
            {entry.scope ? <span class="ld-entry-scope">{entry.scope}</span> : null}
          </span>
          <span class={entry.failed ? "ld-entry-state failed" : "ld-entry-state"}>
            {entry.failed ? "Could not load" : entry.loading ? "\u00A0" : entry.stateLine || "\u00A0"}
          </span>
        </span>
        <Chevron />
      </button>
    </li>
  );

  // Phone: entries list
  if (!wide) {
    let flatIdx = 0;
    return (
      <>
        <TopBar title={placeTitle} back={phoneRootBack} search={openFind} />
        <LiveBanner />
        <Pane id={placeId} label={placeTitle} main print class={`${placeId} ld-phone-list-pane`}>
          {topBanner}
          {listBar !== undefined ? <div class="ld-list-bar">{listBar}</div> : null}
          {sections !== undefined ? (
            <div class="ld-sections" ref={el => { listRef.current = el; }}>
              {sections.map(section => (
                section.title ? (
                  <Section key={section.id} id={`${placeId}-sec-${section.id}`} title={section.title}>
                    <ul class="ld-phone-group" aria-label={section.title}>
                      {section.entries.map(entry => renderPhoneRow(entry, flatIdx++))}
                    </ul>
                  </Section>
                ) : (
                  <section class="ld-list-section" key={section.id}>
                    <ul class="ld-phone-group" aria-label={placeTitle}>
                      {section.entries.map(entry => renderPhoneRow(entry, flatIdx++))}
                    </ul>
                  </section>
                )
              ))}
              {phoneFooter ? <ul class="ld-phone-group">{phoneFooter}</ul> : null}
            </div>
          ) : (
            <ul class="ld-phone-group" aria-label={placeTitle} ref={el => { listRef.current = el; }}>
              {flatEntries.map((entry, idx) => renderPhoneRow(entry, idx))}
              {phoneFooter}
            </ul>
          )}
        </Pane>
      </>
    );
  }

  const renderDesktopRow = (entry: ListDetailEntry<K>, idx: number) => {
    const isCurrent = entry.id === activeId;
    return (
      <li key={entry.id}>
        <button
          type="button"
          class="ld-entry"
          data-entry-id={entry.id}
          aria-current={isCurrent ? "page" : undefined}
          tabIndex={isCurrent ? 0 : -1}
          onClick={() => onSelect(entry.id, false)}
          onKeyDown={ev => onListKeyDown(ev, idx)}
        >
          <span class="ld-entry-icon">{entry.icon}</span>
          <span class="ld-entry-text">
            <span class="ld-entry-head">
              <span class="ld-entry-title">{entry.title}</span>
              {entry.scope ? <span class="ld-entry-scope">{entry.scope}</span> : null}
            </span>
            <span class={entry.failed ? "ld-entry-state failed" : "ld-entry-state"}>
              {entry.failed ? "Could not load" : entry.loading ? "\u00A0" : entry.stateLine || "\u00A0"}
            </span>
          </span>
        </button>
      </li>
    );
  };

  let desktopFlatIdx = 0;

  // Desktop & tablet: split list (400 px / 320 px portrait tablet) beside detail (max 720 px, fixed left edge)
  return (
    <>
      <TopBar title={placeTitle} lead />
      <LiveBanner />
      <ListSplit
        own="var(--ld-list-own)"
        controlsId={`${placeId}-list`}
        class={`${placeId} ld-split`}
        dataLdPlace={placeId}
        measureSelector=".ld-entry"
        nameSelector=".ld-entry-title"
        pane={
          <Pane id={`${placeId}-list`} label={`${placeTitle} entries`} class="ld-list-pane">
            {listBar !== undefined ? <div class="ld-list-bar">{listBar}</div> : null}
            {sections !== undefined ? (
              <div class="ld-sections" ref={el => { listRef.current = el; }}>
                {sections.map(section => (
                  section.title ? (
                    <Section key={section.id} id={`${placeId}-sec-${section.id}`} title={section.title}>
                      <ul class="ld-list" aria-label={section.title}>
                        {section.entries.map(entry => renderDesktopRow(entry, desktopFlatIdx++))}
                      </ul>
                    </Section>
                  ) : (
                    <section class="ld-list-section" key={section.id}>
                      <ul class="ld-list" aria-label={placeTitle}>
                        {section.entries.map(entry => renderDesktopRow(entry, desktopFlatIdx++))}
                      </ul>
                    </section>
                  )
                ))}
              </div>
            ) : (
              <ul class="ld-list" aria-label={placeTitle} ref={el => { listRef.current = el; }}>
                {flatEntries.map((entry, idx) => renderDesktopRow(entry, idx))}
              </ul>
            )}
          </Pane>
        }
      >
        <Pane id={`${placeId}-detail`} label={active?.title ?? placeTitle} main print class="ld-detail-pane">
          {active !== null ? (
            <div class="ld-detail-inner" key={active.id} data-ld-detail={active.id} ref={detailRef} onKeyDown={onDetailKeyDown}>
              {topBanner}
              {renderHead !== undefined ? (
                renderHead(active)
              ) : (
                <div class="ld-detail-head">
                  <div class="ld-detail-title-row">
                    <h2 class="ld-detail-title" tabIndex={-1} ref={detailTitleRef}>
                      {active.title}
                    </h2>
                    {active.scope ? <span class="ld-detail-scope">{active.scope}</span> : null}
                  </div>
                  {active.sentence !== undefined ? <p class="ld-detail-sentence">{active.sentence}</p> : null}
                </div>
              )}
              {active.failed ? (
                <Banner tone="failure" action={active.onRetry ? { label: "Try again", onClick: active.onRetry } : undefined}>
                  Could not load.
                </Banner>
              ) : (
                active.renderDetail()
              )}
            </div>
          ) : null}
        </Pane>
      </ListSplit>
    </>
  );
}
