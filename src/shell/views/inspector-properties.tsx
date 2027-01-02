// Lazily loaded Markdown Properties section for the Inspector (`Info`), sharing the exact
// pure classifier, ordering, bounds, and wording with `@avioos/editor`'s reader via `apps/editor/properties.ts`.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  extractFrontmatterBlock,
  extractProperties,
  extractSupersedesItems,
  extractTagChipItems,
  isQueriesListEntry,
  plainPropertyMultiline,
  plainPropertyText,
  PROPERTIES_PREVIEW_COUNT,
  PROPERTIES_WHOLE_MAX,
  PROPERTY_CHIP_CHAR_CAP,
  PROPERTY_FAULT_LINE_CAP,
  PROPERTY_LIST_CHIP_CAP,
  PROPERTY_LIST_CHIP_STEP,
  PROPERTY_NAME_CHAR_CAP,
  PROPERTY_VALUE_CHAR_CAP,
  webPropertyDisplayText,
  webPropertyHref,
  type PropertyEntry,
  type PropertyScalarItem,
  type TagChipItem,
} from "../../../apps/editor/properties";
import { supersedesDisplayText, supersedesKeyOf } from "../../shared/supersedes";
import { go } from "../address";
import { openFindTag } from "../find-tag-open";
import { Button, Section } from "../ui/components";
import { KeyValue } from "../ui/key-value";
import { NoteLink } from "../ui/note-link";
import { TagChip } from "../ui/tag-chip";
import { saidDate, saidWhenFully } from "../when-fully";

export interface InspectorPropertiesProps {
  atomId: string;
  rawText: string;
  fields: Record<string, unknown> | null;
  frontmatterError: string | null;
  canEdit?: boolean;
  supersedesLinks?: ReadonlyMap<string, { id: string; name: string }>;
}

function sliceChars(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

function TickOrNo({ checked }: { checked: boolean }) {
  if (checked) {
    return (
      <span class="prop-tick">
        <span aria-hidden="true">✓</span>
        <span class="visually-hidden">Yes</span>
      </span>
    );
  }
  return <span class="kv-quiet">No</span>;
}

function ScalarChip({ item, capChars }: { item: PropertyScalarItem; capChars: boolean }) {
  if (item.kind === "none") return <span class="kv-quiet"><bdi dir="auto">—</bdi></span>;
  if (item.kind === "tick") return <TickOrNo checked={item.checked} />;
  if (item.kind === "link") {
    const href = webPropertyHref(item.href);
    if (href !== null) {
      const display = webPropertyDisplayText(item.href, href, item.text);
      const shown = capChars ? sliceChars(display, PROPERTY_CHIP_CHAR_CAP).text : display;
      return (
        <a class="prop-link" href={href} target="_blank" rel="noopener noreferrer">
          <bdi dir="auto">{shown}</bdi>
        </a>
      );
    }
  }
  const shown = capChars ? sliceChars(item.text, PROPERTY_CHIP_CHAR_CAP).text : item.text;
  return <bdi dir="auto">{shown}</bdi>;
}

function ClampedValue({ text, code = false, href }: { text: string; code?: boolean; href?: string }) {
  const [open, setOpen] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const focusOnOpenRef = useRef(false);
  const boxRef = useRef<HTMLDivElement | HTMLElement>(null);
  const clipped = sliceChars(text, PROPERTY_VALUE_CHAR_CAP);
  const shown = open ? text : clipped.text;

  useLayoutEffect(() => {
    if (open) return;
    const el = boxRef.current;
    if (el === null) return;
    const check = () => {
      if (el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1) setOverflows(true);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(check);
    obs.observe(el);
    return () => obs.disconnect();
  }, [open, shown]);

  useEffect(() => {
    if (!open || !focusOnOpenRef.current) return;
    focusOnOpenRef.current = false;
    const el = boxRef.current;
    if (el === null) return;
    const link = el.querySelector<HTMLElement>("a.prop-link");
    (link ?? el).focus({ preventScroll: true });
  }, [open]);

  const showMore = !open && (clipped.truncated || overflows);
  return (
    <div class="prop-value-wrap">
      {code ? (
        <pre class="prop-code">
          <code ref={boxRef as { current: HTMLElement | null }} tabIndex={open ? -1 : undefined} class={open ? undefined : "prop-clamped"}>
            <bdi dir="auto">{shown}</bdi>
          </code>
        </pre>
      ) : (
        <div ref={boxRef as { current: HTMLDivElement | null }} tabIndex={open ? -1 : undefined} class={open ? "prop-text" : "prop-text prop-clamped"}>
          {href !== undefined ? (
            <a class="prop-link" href={href} target="_blank" rel="noopener noreferrer">
              <bdi dir="auto">{shown}</bdi>
            </a>
          ) : (
            <bdi dir="auto">{shown}</bdi>
          )}
        </div>
      )}
      {showMore ? (
        <div class="prop-more-row">
          <Button
            kind="quiet"
            onClick={() => {
              focusOnOpenRef.current = true;
              setOpen(true);
            }}
          >
            Show more
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ListChips({ items }: { items: readonly PropertyScalarItem[] }) {
  const [shownCount, setShownCount] = useState(() => Math.min(items.length, PROPERTY_LIST_CHIP_CAP));
  const [expandedChars, setExpandedChars] = useState(false);
  const chipsRef = useRef<HTMLDivElement>(null);
  const pendingFocusIndexRef = useRef<number | "wrap" | null>(null);
  const visible = items.slice(0, shownCount);
  const remaining = items.length - visible.length;
  const hasTruncated =
    !expandedChars &&
    visible.some(it => it.kind !== "none" && it.kind !== "tick" && it.text.length > PROPERTY_CHIP_CHAR_CAP);

  useLayoutEffect(() => {
    const wrap = chipsRef.current;
    if (wrap === null) return;
    const measure = () => {
      const canRange = typeof document.createRange === "function";
      for (const chip of wrap.querySelectorAll<HTMLElement>(".prop-chip, .tag-chip")) {
        const bdi = chip.querySelector("bdi");
        if (bdi === null) continue;
        let rects = bdi.getClientRects();
        if (canRange) {
          const range = document.createRange();
          range.selectNodeContents(bdi);
          rects = range.getClientRects();
        }
        let firstTop: number | null = null;
        let wrapped = false;
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i]!;
          if (r.width === 0 && r.height === 0) continue;
          const top = Math.round(r.top);
          if (firstTop === null) firstTop = top;
          else if (Math.abs(top - firstTop) > 1) {
            wrapped = true;
            break;
          }
        }
        chip.dataset.wrapped = wrapped ? "1" : "";
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(measure);
    obs.observe(wrap);
    return () => obs.disconnect();
  }, [shownCount, expandedChars]);

  useEffect(() => {
    const pending = pendingFocusIndexRef.current;
    if (pending === null) return;
    const wrap = chipsRef.current;
    if (wrap === null) return;
    if (pending === "wrap") {
      pendingFocusIndexRef.current = null;
      wrap.focus({ preventScroll: true });
      return;
    }
    const chips = wrap.querySelectorAll<HTMLElement>(".prop-chip, .tag-chip");
    const chip = chips[pending];
    if (chip === undefined) return;
    pendingFocusIndexRef.current = null;
    const link = chip.querySelector<HTMLElement>("a.prop-link");
    (link ?? chip).focus({ preventScroll: true });
  }, [shownCount, expandedChars]);

  return (
    <div class="prop-value-wrap">
      <div ref={chipsRef} class="prop-chips" tabIndex={-1}>
        {visible.map((item, i) => (
          <span class="prop-chip" key={i} tabIndex={-1}>
            <ScalarChip item={item} capChars={!expandedChars} />
          </span>
        ))}
      </div>
      {remaining > 0 || hasTruncated ? (
        <div class="prop-more-row">
          <Button
            kind="quiet"
            onClick={() => {
              pendingFocusIndexRef.current = remaining > 0 ? shownCount : "wrap";
              setExpandedChars(true);
              setShownCount(n => Math.min(items.length, n + PROPERTY_LIST_CHIP_STEP));
            }}
          >
            {remaining > 0 ? `${remaining} more` : "Show more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function QueriesList({ atomId, items }: { atomId: string; items: readonly PropertyScalarItem[] }) {
  const [openFor, setOpenFor] = useState<string | null>(null);
  const [shownCount, setShownCount] = useState(() => Math.min(items.length, PROPERTY_LIST_CHIP_CAP));
  const [expandedChars, setExpandedChars] = useState(false);
  const showBtnRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const pendingFocusRef = useRef<"first" | "show" | number | null>(null);
  const open = openFor === atomId;

  useEffect(() => {
    setShownCount(Math.min(items.length, PROPERTY_LIST_CHIP_CAP));
    setExpandedChars(false);
  }, [atomId, items.length]);

  useEffect(() => {
    const pending = pendingFocusRef.current;
    if (pending === null) return;
    if (pending === "show") {
      if (open) return;
      pendingFocusRef.current = null;
      showBtnRef.current?.focus({ preventScroll: true });
      return;
    }
    if (!open) return;
    const rows = listRef.current?.querySelectorAll<HTMLElement>("li");
    const idx = pending === "first" ? 0 : pending;
    const target = rows?.[idx];
    if (target === undefined) return;
    pendingFocusRef.current = null;
    const link = target.querySelector<HTMLElement>("a.prop-link");
    (link ?? target).focus({ preventScroll: true });
  }, [open, shownCount]);

  if (!open) {
    return (
      <div class="prop-queries-summary" data-role="queries-summary">
        <span class="prop-queries-count">{items.length}</span>
        <Button
          kind="quiet"
          expanded={false}
          buttonRef={showBtnRef}
          onClick={() => {
            pendingFocusRef.current = "first";
            setOpenFor(atomId);
          }}
        >
          Show
        </Button>
      </div>
    );
  }

  const visible = items.slice(0, shownCount);
  const remaining = items.length - visible.length;
  const hasTruncated =
    !expandedChars &&
    visible.some(it => it.kind !== "none" && it.kind !== "tick" && it.text.length > PROPERTY_CHIP_CHAR_CAP);

  return (
    <div class="prop-value-wrap prop-queries-expanded" data-role="queries-expanded">
      <ul ref={listRef} class="prop-queries-list">
        {visible.map((item, i) => (
          <li key={i} class="prop-queries-item" tabIndex={-1}>
            <ScalarChip item={item} capChars={!expandedChars} />
          </li>
        ))}
      </ul>
      <div class="prop-queries-actions">
        {remaining > 0 || hasTruncated ? (
          <Button
            kind="quiet"
            onClick={() => {
              pendingFocusRef.current = remaining > 0 ? shownCount : "first";
              setExpandedChars(true);
              setShownCount(n => Math.min(items.length, n + PROPERTY_LIST_CHIP_STEP));
            }}
          >
            {remaining > 0 ? `${remaining} more` : "Show more"}
          </Button>
        ) : null}
        <Button
          kind="quiet"
          expanded={true}
          onClick={() => {
            pendingFocusRef.current = "show";
            setOpenFor(null);
          }}
        >
          Show fewer
        </Button>
      </div>
    </div>
  );
}

function TagChips({ items }: { items: readonly TagChipItem[] }) {
  const [shownCount, setShownCount] = useState(() => Math.min(items.length, PROPERTY_LIST_CHIP_CAP));
  const [expandedChars, setExpandedChars] = useState(false);
  const chipsRef = useRef<HTMLDivElement>(null);
  const pendingFocusIndexRef = useRef<number | "wrap" | null>(null);
  const visible = items.slice(0, shownCount);
  const remaining = items.length - visible.length;
  const hasTruncated =
    !expandedChars &&
    visible.some(it => it.text.length > PROPERTY_CHIP_CHAR_CAP);

  useLayoutEffect(() => {
    const wrap = chipsRef.current;
    if (wrap === null) return;
    const measure = () => {
      const canRange = typeof document.createRange === "function";
      for (const chip of wrap.querySelectorAll<HTMLElement>(".prop-chip, .tag-chip")) {
        const bdi = chip.querySelector("bdi");
        if (bdi === null) continue;
        let rects = bdi.getClientRects();
        if (canRange) {
          const range = document.createRange();
          range.selectNodeContents(bdi);
          rects = range.getClientRects();
        }
        let firstTop: number | null = null;
        let wrapped = false;
        for (let i = 0; i < rects.length; i++) {
          const r = rects[i]!;
          if (r.width === 0 && r.height === 0) continue;
          const top = Math.round(r.top);
          if (firstTop === null) firstTop = top;
          else if (Math.abs(top - firstTop) > 1) {
            wrapped = true;
            break;
          }
        }
        chip.dataset.wrapped = wrapped ? "1" : "";
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(measure);
    obs.observe(wrap);
    return () => obs.disconnect();
  }, [shownCount, expandedChars]);

  useEffect(() => {
    const pending = pendingFocusIndexRef.current;
    if (pending === null) return;
    const wrap = chipsRef.current;
    if (wrap === null) return;
    if (pending === "wrap") {
      pendingFocusIndexRef.current = null;
      wrap.focus({ preventScroll: true });
      return;
    }
    const chips = wrap.querySelectorAll<HTMLElement>(".prop-chip, .tag-chip");
    const chip = chips[pending];
    if (chip === undefined) return;
    pendingFocusIndexRef.current = null;
    const focusable = chip.matches("button") ? chip : chip.querySelector<HTMLElement>("a.prop-link, button");
    (focusable ?? chip).focus({ preventScroll: true });
  }, [shownCount, expandedChars]);

  return (
    <div class="prop-value-wrap">
      <div ref={chipsRef} class="prop-chips" tabIndex={-1}>
        {visible.map((entry, i) => {
          if (entry.tag !== null) {
            const shown = expandedChars ? entry.text : sliceChars(entry.text, PROPERTY_CHIP_CHAR_CAP).text;
            const tag = entry.tag;
            return (
              <TagChip tag={tag} key={i} onPress={el => openFindTag(tag, el)}>
                <bdi dir="auto">{shown}</bdi>
              </TagChip>
            );
          }
          if (entry.item !== undefined) {
            return (
              <span class="prop-chip" key={i} tabIndex={-1}>
                <ScalarChip item={entry.item} capChars={!expandedChars} />
              </span>
            );
          }
          const shown = expandedChars ? entry.text : sliceChars(entry.text, PROPERTY_CHIP_CHAR_CAP).text;
          return (
            <span class="prop-chip" key={i} tabIndex={-1}>
              <bdi dir="auto">{shown}</bdi>
            </span>
          );
        })}
      </div>
      {remaining > 0 || hasTruncated ? (
        <div class="prop-more-row">
          <Button
            kind="quiet"
            onClick={() => {
              pendingFocusIndexRef.current = remaining > 0 ? shownCount : "wrap";
              setExpandedChars(true);
              setShownCount(n => Math.min(items.length, n + PROPERTY_LIST_CHIP_STEP));
            }}
          >
            {remaining > 0 ? `${remaining} more` : "Show more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function renderPropertyValue(
  entry: PropertyEntry,
  atomId: string,
  supersedesLinks?: ReadonlyMap<string, { id: string; name: string }>,
) {
  if (isQueriesListEntry(entry)) return <QueriesList atomId={atomId} items={entry.value.items} />;
  const tagItems = extractTagChipItems(entry);
  if (tagItems !== null) return <TagChips items={tagItems} />;
  const supersedesItems = extractSupersedesItems(entry, { formatDate: saidDate, formatDateTime: saidWhenFully });
  if (supersedesItems !== null) {
    const shownItems = supersedesItems.slice(0, PROPERTY_LIST_CHIP_CAP);
    return (
      <div class="prop-supersedes-list">
        {shownItems.map((it, idx) => {
          const supKey = it.raw !== null ? supersedesKeyOf(it.raw) : null;
          const target =
            supersedesLinks !== undefined && supKey !== null ? supersedesLinks.get(supKey) : undefined;
          const display =
            target !== undefined && it.raw !== null
              ? plainPropertyText(supersedesDisplayText(it.raw))
              : it.text;
          const label = sliceChars(display, PROPERTY_CHIP_CHAR_CAP).text;
          if (target !== undefined) {
            return (
              <NoteLink key={idx} onClick={() => go({ place: "atoms", id: target.id })}>
                {label}
              </NoteLink>
            );
          }
          return (
            <span key={idx} class="prop-text">
              {it.item !== undefined ? <ScalarChip item={it.item} capChars /> : <bdi dir="auto">{label}</bdi>}
            </span>
          );
        })}
      </div>
    );
  }
  const val = entry.value;
  if (val.kind === "none") return <span class="kv-quiet"><bdi dir="auto">—</bdi></span>;
  if (val.kind === "tick") return <TickOrNo checked={val.checked} />;
  if (val.kind === "list") return <ListChips items={val.items} />;
  if (val.kind === "nested") return <ClampedValue text={val.text} code />;
  if (val.kind === "link") {
    const href = webPropertyHref(val.href);
    if (href !== null) return <ClampedValue text={webPropertyDisplayText(val.href, href, val.text)} href={href} />;
  }
  return <ClampedValue text={val.text} />;
}

export function InspectorProperties({ atomId, rawText, fields, frontmatterError, canEdit = false, supersedesLinks }: InspectorPropertiesProps) {
  const [expandedFor, setExpandedFor] = useState<string | null>(null);
  const [rawOpenFor, setRawOpenFor] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const faultCodeRef = useRef<HTMLPreElement>(null);
  const focusExpandedRowRef = useRef(false);
  const focusFaultCodeRef = useRef(false);
  const showAll = expandedFor === atomId;
  const rawOpen = rawOpenFor === atomId;
  const headingId = `inspector-props-${atomId}`;

  useEffect(() => {
    if (!showAll || !focusExpandedRowRef.current) return;
    focusExpandedRowRef.current = false;
    const rows = wrapRef.current?.querySelectorAll<HTMLElement>(".fields.properties .field-row");
    const firstNew = rows?.[PROPERTIES_PREVIEW_COUNT];
    if (firstNew === undefined) return;
    const dd = firstNew.querySelector<HTMLElement>("dd");
    const link = dd?.querySelector<HTMLElement>("a.prop-link, button:not([hidden])");
    const target = link ?? dd;
    if (target === null || target === undefined) return;
    if (target === dd) target.tabIndex = -1;
    target.focus({ preventScroll: true });
  }, [showAll]);

  useEffect(() => {
    if (!rawOpen || !focusFaultCodeRef.current) return;
    focusFaultCodeRef.current = false;
    faultCodeRef.current?.focus({ preventScroll: true });
  }, [rawOpen]);

  const entries = useMemo(
    () =>
      frontmatterError !== null
        ? []
        : extractProperties(rawText, fields, { formatDate: saidDate, formatDateTime: saidWhenFully }),
    [rawText, fields, frontmatterError],
  );

  if (frontmatterError !== null) {
    const rawBlock = extractFrontmatterBlock(rawText) ?? "";
    const lines = rawBlock === "" ? [] : rawBlock.split("\n");
    const lineCapped = lines.length > PROPERTY_FAULT_LINE_CAP;
    const lineCut = lineCapped ? lines.slice(0, PROPERTY_FAULT_LINE_CAP).join("\n") : rawBlock;
    const charCut = sliceChars(lineCut, PROPERTY_VALUE_CHAR_CAP);
    const escapedCut = sliceChars(plainPropertyMultiline(charCut.text), PROPERTY_VALUE_CHAR_CAP);
    const capped = lineCapped || charCut.truncated || escapedCut.truncated;
    const shownRaw = !rawOpen && capped ? escapedCut.text : plainPropertyMultiline(rawBlock);
    return (
      <Section id={headingId} title="Properties">
        <div class="prop-fault" data-role="inspector-properties-fault">
          <p class="prop-fault-title">These properties could not be read.</p>
          <p class="prop-fault-guidance">
            {canEdit
              ? "There is a mistake in the lines at the top of this note. Edit the note to correct it."
              : "There is a mistake in the lines at the top of this note."}
          </p>
          <p class="prop-fault-reason">
            <bdi dir="auto">{plainPropertyText(frontmatterError)}</bdi>
          </p>
          {rawBlock !== "" ? (
            <>
              <pre ref={faultCodeRef} class="prop-code" tabIndex={rawOpen ? -1 : undefined}>
                <code>
                  <bdi dir="auto">{shownRaw}</bdi>
                </code>
              </pre>
              {capped && !rawOpen ? (
                <div class="prop-more-row">
                  <Button
                    kind="quiet"
                    onClick={() => {
                      focusFaultCodeRef.current = true;
                      setRawOpenFor(atomId);
                    }}
                  >
                    Show more
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </Section>
    );
  }

  if (entries.length === 0) return null;

  const overLimit = entries.length > PROPERTIES_WHOLE_MAX;
  const shownEntries = overLimit && !showAll ? entries.slice(0, PROPERTIES_PREVIEW_COUNT) : entries;
  const moreCount = entries.length - PROPERTIES_PREVIEW_COUNT;

  return (
    <Section id={headingId} title="Properties">
      <div ref={wrapRef}>
        <KeyValue
          look="rows"
          class="properties"
          labelledBy={headingId}
          entries={shownEntries.map(entry => ({
            key: `p:${entry.key}`,
            labelContent: entry.labelQuiet ? (
              <span class="kv-quiet">
                <bdi dir="auto">{entry.label}</bdi>
              </span>
            ) : (
              <span class="prop-name" title={entry.label}>
                <bdi dir="auto">{sliceChars(entry.label, PROPERTY_NAME_CHAR_CAP).text}</bdi>
              </span>
            ),
            value: renderPropertyValue(entry, atomId, supersedesLinks),
          }))}
        />
      </div>
      {overLimit && !showAll ? (
        <div class="prop-list-more">
          <Button
            kind="quiet"
            onClick={() => {
              focusExpandedRowRef.current = true;
              setExpandedFor(atomId);
            }}
          >
            {`${moreCount} more`}
          </Button>
        </div>
      ) : null}
    </Section>
  );
}
