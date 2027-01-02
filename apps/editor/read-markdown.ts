// FL16: lightweight read-only Markdown view for `@avioos/editor`.
// Renders server-parsed Markdown properties (via shared pure `properties.ts`) and ONLY the
// DOMPurify-sanitized rendered text (no toolbar, no Write/Save/LF/BOM chrome, no CodeMirror).

import { supersedesDisplayText, supersedesKeyOf } from "../../src/shared/supersedes";
import { splitFrontmatter } from "./frontmatter";
import type { AtomRecord } from "./io";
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
  type PropertyEntry,
  type PropertyScalarItem,
  type SupersedesItem,
  type TagChipItem,
} from "./properties";
import { createMarkdownRenderer, formatDisplayLinkUrl, HEADING_ID_PREFIX, slugifyHeading } from "./sanitize";
import { ensureMarkdownStyles } from "./styles";
import { applyWikiLinksState, hydrateWikiLinks, type WikiLinkNode } from "./wiki-links";

function sliceChars(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}…`, truncated: true };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mountReadMarkdown(
  container: HTMLElement,
  atom: AtomRecord,
  opts?: { showProperties?: boolean; parentOrigin?: string | null; canEdit?: boolean },
): { dispose(): void } {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const parentOrigin = opts?.parentOrigin ?? null;
  const canEdit = opts?.canEdit === true;
  const initialExpanded = opts?.showProperties !== false;
  ensureMarkdownStyles(doc);

  const renderer = win !== null ? createMarkdownRenderer(win) : null;
  container.textContent = "";

  const root = doc.createElement("div");
  root.className = "app-root";
  root.dataset.mode = "read";

  // Safe in-app link bar for external/mailto addresses and missing `#section` anchors (SH8 has no allow-popups).
  const linkBar = doc.createElement("div");
  linkBar.className = "md-link-bar";
  linkBar.dataset.role = "link-bar";
  linkBar.setAttribute("role", "region");
  linkBar.setAttribute("aria-label", "Link address");
  linkBar.hidden = true;

  const linkPrompt = doc.createElement("span");
  linkPrompt.className = "md-link-prompt";
  linkPrompt.dataset.role = "link-prompt";

  const linkUrlInput = doc.createElement("input");
  linkUrlInput.type = "text";
  linkUrlInput.readOnly = true;
  linkUrlInput.className = "md-field-input md-link-url";
  linkUrlInput.dataset.role = "link-url";
  linkUrlInput.setAttribute("aria-label", "Link address");

  const linkActions = doc.createElement("div");
  linkActions.className = "banner-actions";

  const linkCopyBtn = doc.createElement("button");
  linkCopyBtn.type = "button";
  linkCopyBtn.className = "btn btn-primary";
  linkCopyBtn.dataset.role = "link-copy";
  linkCopyBtn.textContent = "Copy";

  const linkCloseBtn = doc.createElement("button");
  linkCloseBtn.type = "button";
  linkCloseBtn.className = "btn";
  linkCloseBtn.dataset.role = "link-close";
  linkCloseBtn.textContent = "Close";

  linkActions.append(linkCopyBtn, linkCloseBtn);
  linkBar.append(linkPrompt, linkUrlInput, linkActions);

  const raw = typeof atom.doc.text === "string" ? atom.doc.text : "";
  const normalized = (raw.startsWith("\uFEFF") ? raw.slice(1) : raw).replace(/\r\n/g, "\n");
  const { body } = splitFrontmatter(normalized);

  const frontmatterError =
    typeof atom.doc.frontmatter_error === "string" && atom.doc.frontmatter_error.trim() !== ""
      ? atom.doc.frontmatter_error
      : null;
  const serverFields = isPlainRecord(atom.doc.fields) ? atom.doc.fields : null;
  const entries = frontmatterError === null ? extractProperties(raw, serverFields) : [];

  const clampTargets: Array<{ el: HTMLElement; btn: HTMLButtonElement; expanded: boolean }> = [];
  let resizeObserver: ResizeObserver | null = null;
  let rafId: number | null = null;
  let hasTagChips = false;
  let hasSupersedes = false;
  const supersedesSlots: Array<{
    key: string;
    el: HTMLElement;
    text: string;
    raw: string;
    item?: PropertyScalarItem;
    capChars: boolean;
  }> = [];

  function fillSupersedesSlot(slot: (typeof supersedesSlots)[number], resolved: boolean): void {
    slot.el.textContent = "";
    const display = resolved ? plainPropertyText(supersedesDisplayText(slot.raw)) : slot.text;
    const shown = slot.capChars ? sliceChars(display, PROPERTY_CHIP_CHAR_CAP).text : display;
    if (resolved) {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "md-prop-note-link";
      btn.dataset.supersedesKey = slot.key;
      btn.append(makeBdi(shown));
      slot.el.append(btn);
    } else if (slot.item !== undefined) {
      slot.el.append(renderScalarNode(slot.item, slot.capChars));
    } else {
      slot.el.append(makeBdi(shown));
    }
  }

  function makeBdi(text: string): HTMLElement {
    const bdi = doc.createElement("bdi");
    bdi.setAttribute("dir", "auto");
    bdi.textContent = text;
    return bdi;
  }

  function makeMoreButton(label: string, role = "property-more"): HTMLButtonElement {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "md-prop-more";
    btn.dataset.role = role;
    btn.textContent = label;
    return btn;
  }

  function renderScalarNode(item: PropertyScalarItem, capChars: boolean): HTMLElement {
    if (item.kind === "none") {
      const span = doc.createElement("span");
      span.className = "md-prop-quiet";
      span.append(makeBdi("—"));
      return span;
    }
    if (item.kind === "tick") {
      if (item.checked) {
        const span = doc.createElement("span");
        span.className = "md-prop-tick";
        const mark = doc.createElement("span");
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = "✓";
        const sr = doc.createElement("span");
        sr.className = "md-sr-only";
        sr.textContent = "Yes";
        span.append(mark, sr);
        return span;
      }
      const span = doc.createElement("span");
      span.className = "md-prop-quiet";
      span.textContent = "No";
      return span;
    }
    if (item.kind === "link") {
      const formatted = formatDisplayLinkUrl(item.href);
      if (formatted.ok) {
        const a = doc.createElement("a");
        a.className = "md-prop-link";
        a.setAttribute("href", formatted.href);
        a.setAttribute("rel", "noopener noreferrer");
        const shown = capChars ? sliceChars(item.text, PROPERTY_CHIP_CHAR_CAP).text : item.text;
        a.append(makeBdi(shown));
        return a;
      }
    }
    const shown = capChars ? sliceChars(item.text, PROPERTY_CHIP_CHAR_CAP).text : item.text;
    return makeBdi(shown);
  }

  function renderEntryRow(entry: PropertyEntry): HTMLElement {
    const row = doc.createElement("div");
    row.className = "md-prop-row";

    const dt = doc.createElement("dt");
    if (entry.labelQuiet) {
      const quiet = doc.createElement("span");
      quiet.className = "md-prop-quiet";
      quiet.append(makeBdi(entry.label));
      dt.append(quiet);
    } else {
      const nameWrap = doc.createElement("div");
      nameWrap.className = "md-prop-name";
      nameWrap.title = entry.label;
      nameWrap.append(makeBdi(sliceChars(entry.label, PROPERTY_NAME_CHAR_CAP).text));
      dt.append(nameWrap);
    }

    const dd = doc.createElement("dd");
    const val = entry.value;

    let tagItems: TagChipItem[] | null = null;
    let supersedesItems: SupersedesItem[] | null = null;
    if (val.kind === "none" || val.kind === "tick") {
      dd.append(renderScalarNode(val, false));
    } else if (val.kind === "link") {
      const formatted = formatDisplayLinkUrl(val.href);
      if (formatted.ok) {
        const clipped = sliceChars(val.text, PROPERTY_VALUE_CHAR_CAP);
        const wrap = doc.createElement("div");
        wrap.className = "md-prop-text md-prop-clamped";
        const a = doc.createElement("a");
        a.className = "md-prop-link";
        a.setAttribute("href", formatted.href);
        a.setAttribute("rel", "noopener noreferrer");
        const bdi = makeBdi(clipped.text);
        a.append(bdi);
        wrap.append(a);
        dd.append(wrap);
        const moreBtn = makeMoreButton("Show more");
        moreBtn.hidden = !clipped.truncated;
        const entryClamp = { el: wrap, btn: moreBtn, expanded: false };
        clampTargets.push(entryClamp);
        moreBtn.addEventListener("click", () => {
          entryClamp.expanded = true;
          bdi.textContent = val.text;
          wrap.classList.remove("md-prop-clamped");
          moreBtn.hidden = true;
          a.focus?.();
        });
        dd.append(moreBtn);
      } else {
        const clipped = sliceChars(val.text, PROPERTY_VALUE_CHAR_CAP);
        const wrap = doc.createElement("div");
        wrap.className = "md-prop-text md-prop-clamped";
        const bdi = makeBdi(clipped.text);
        wrap.append(bdi);
        dd.append(wrap);
        const moreBtn = makeMoreButton("Show more");
        moreBtn.hidden = !clipped.truncated;
        const entryClamp = { el: wrap, btn: moreBtn, expanded: false };
        clampTargets.push(entryClamp);
        moreBtn.addEventListener("click", () => {
          entryClamp.expanded = true;
          bdi.textContent = val.text;
          wrap.classList.remove("md-prop-clamped");
          moreBtn.hidden = true;
          wrap.tabIndex = -1;
          wrap.focus?.();
        });
        dd.append(moreBtn);
      }
    } else if ((tagItems = extractTagChipItems(entry)) !== null) {
      const items = tagItems;
      const chips = doc.createElement("div");
      chips.className = "md-prop-chips";
      chips.tabIndex = -1;
      if (items.some(it => it.tag !== null)) hasTagChips = true;
      let shownCount = 0;
      let expandedChars = false;
      const chipNodes: Array<{ entry: TagChipItem; el: HTMLElement }> = [];

      const buildTagChip = (item: TagChipItem, capChars: boolean): HTMLElement => {
        if (item.tag !== null) {
          hasTagChips = true;
          const btn = doc.createElement("button");
          btn.type = "button";
          btn.className = "md-prop-chip md-prop-tag-chip";
          btn.dataset.tag = item.tag;
          const shown = capChars ? sliceChars(item.text, PROPERTY_CHIP_CHAR_CAP).text : item.text;
          btn.append(makeBdi(shown));
          return btn;
        }
        const span = doc.createElement("span");
        span.className = "md-prop-chip";
        span.tabIndex = -1;
        if (item.item !== undefined) {
          span.append(renderScalarNode(item.item, capChars));
        } else {
          const shown = capChars ? sliceChars(item.text, PROPERTY_CHIP_CHAR_CAP).text : item.text;
          span.append(makeBdi(shown));
        }
        return span;
      };

      const appendTagChip = (item: TagChipItem) => {
        const el = buildTagChip(item, !expandedChars);
        chips.append(el);
        chipNodes.push({ entry: item, el });
      };

      const initial = Math.min(items.length, PROPERTY_LIST_CHIP_CAP);
      for (let i = 0; i < initial; i++) appendTagChip(items[i]!);
      shownCount = initial;
      dd.append(chips);

      const hasTruncatedChip = items
        .slice(0, shownCount)
        .some(it => it.text.length > PROPERTY_CHIP_CHAR_CAP);
      if (items.length > shownCount || hasTruncatedChip) {
        const remaining = items.length - shownCount;
        const moreBtn = makeMoreButton(remaining > 0 ? `${remaining} more` : "Show more");
        moreBtn.addEventListener("click", () => {
          if (!expandedChars) {
            expandedChars = true;
            for (const node of chipNodes) {
              if (node.entry.text.length > PROPERTY_CHIP_CHAR_CAP) {
                const nextEl = buildTagChip(node.entry, false);
                node.el.replaceWith(nextEl);
                node.el = nextEl;
              }
            }
          }
          const firstNewIdx = shownCount;
          const nextEnd = Math.min(items.length, shownCount + PROPERTY_LIST_CHIP_STEP);
          for (let i = shownCount; i < nextEnd; i++) appendTagChip(items[i]!);
          shownCount = nextEnd;
          scheduleMeasureClamps();
          const left = items.length - shownCount;
          if (left <= 0) {
            moreBtn.hidden = true;
          } else {
            moreBtn.textContent = `${left} more`;
          }
          const firstNewChip = chipNodes[firstNewIdx]?.el;
          const focusTarget = firstNewChip?.matches("button")
            ? firstNewChip
            : (firstNewChip?.querySelector<HTMLElement>("a.md-prop-link, button") ?? firstNewChip ?? chips);
          focusTarget.focus?.();
        });
        dd.append(moreBtn);
      }
    } else if (isQueriesListEntry(entry)) {
      const items = entry.value.items;
      const summary = doc.createElement("div");
      summary.className = "md-prop-queries-summary";
      summary.dataset.role = "queries-summary";
      const countEl = doc.createElement("span");
      countEl.className = "md-prop-queries-count";
      countEl.textContent = String(items.length);
      const showBtn = makeMoreButton("Show");
      showBtn.classList.add("md-prop-queries-toggle");
      showBtn.setAttribute("aria-expanded", "false");
      summary.append(countEl, showBtn);

      const expandedWrap = doc.createElement("div");
      expandedWrap.className = "md-prop-queries-expanded";
      expandedWrap.dataset.role = "queries-expanded";
      expandedWrap.hidden = true;

      const list = doc.createElement("ul");
      list.className = "md-prop-queries-list";
      const itemNodes: Array<{ item: PropertyScalarItem; el: HTMLElement }> = [];
      let shownCount = 0;
      let expandedChars = false;

      const appendItem = (item: PropertyScalarItem) => {
        const li = doc.createElement("li");
        li.className = "md-prop-queries-item";
        li.tabIndex = -1;
        li.append(renderScalarNode(item, !expandedChars));
        list.append(li);
        itemNodes.push({ item, el: li });
      };

      const initial = Math.min(items.length, PROPERTY_LIST_CHIP_CAP);
      for (let i = 0; i < initial; i++) appendItem(items[i]!);
      shownCount = initial;

      const actions = doc.createElement("div");
      actions.className = "md-prop-queries-actions";
      const hasTruncatedItem = items
        .slice(0, shownCount)
        .some(it => it.kind !== "none" && it.kind !== "tick" && it.text.length > PROPERTY_CHIP_CHAR_CAP);
      let moreBtn: HTMLButtonElement | null = null;
      if (items.length > shownCount || hasTruncatedItem) {
        const remaining = items.length - shownCount;
        moreBtn = makeMoreButton(remaining > 0 ? `${remaining} more` : "Show more");
        moreBtn.classList.add("md-prop-queries-toggle");
        moreBtn.addEventListener("click", () => {
          if (!expandedChars) {
            expandedChars = true;
            for (const entryNode of itemNodes) {
              if (entryNode.item.kind !== "none" && entryNode.item.kind !== "tick" && entryNode.item.text.length > PROPERTY_CHIP_CHAR_CAP) {
                entryNode.el.textContent = "";
                entryNode.el.append(renderScalarNode(entryNode.item, false));
              }
            }
          }
          const firstNewIdx = shownCount;
          const nextEnd = Math.min(items.length, shownCount + PROPERTY_LIST_CHIP_STEP);
          for (let i = shownCount; i < nextEnd; i++) appendItem(items[i]!);
          shownCount = nextEnd;
          const left = items.length - shownCount;
          if (left <= 0) {
            moreBtn!.hidden = true;
          } else {
            moreBtn!.textContent = `${left} more`;
          }
          const targetLi = itemNodes[firstNewIdx]?.el ?? itemNodes[0]?.el;
          const focusTarget = targetLi?.querySelector<HTMLElement>("a.md-prop-link") ?? targetLi;
          focusTarget?.focus?.({ preventScroll: true });
        });
        actions.append(moreBtn);
      }

      const fewerBtn = makeMoreButton("Show fewer");
      fewerBtn.classList.add("md-prop-queries-toggle");
      fewerBtn.setAttribute("aria-expanded", "true");
      actions.append(fewerBtn);
      expandedWrap.append(list, actions);

      showBtn.addEventListener("click", () => {
        summary.hidden = true;
        expandedWrap.hidden = false;
        showBtn.setAttribute("aria-expanded", "true");
        const firstLi = itemNodes[0]?.el;
        const focusTarget = firstLi?.querySelector<HTMLElement>("a.md-prop-link") ?? firstLi;
        focusTarget?.focus?.({ preventScroll: true });
      });

      fewerBtn.addEventListener("click", () => {
        expandedWrap.hidden = true;
        summary.hidden = false;
        showBtn.setAttribute("aria-expanded", "false");
        showBtn.focus?.({ preventScroll: true });
      });

      dd.append(summary, expandedWrap);
    } else if ((supersedesItems = extractSupersedesItems(entry)) !== null && (val.kind === "text" || val.kind === "list")) {
      const list = doc.createElement("div");
      list.className = "md-prop-supersedes-list";
      const cap = val.kind === "list" ? PROPERTY_LIST_CHIP_CAP : 1;
      for (const sItem of supersedesItems.slice(0, cap)) {
        const key = sItem.raw !== null ? supersedesKeyOf(sItem.raw) : null;
        if (key !== null && sItem.raw !== null) {
          hasSupersedes = true;
          const slotEl = doc.createElement("span");
          slotEl.className = "md-prop-supersedes-slot";
          slotEl.dataset.supersedesKey = key;
          const slot = { key, el: slotEl, text: sItem.text, raw: sItem.raw, item: sItem.item, capChars: true };
          supersedesSlots.push(slot);
          fillSupersedesSlot(slot, false);
          list.append(slotEl);
        } else if (sItem.item !== undefined) {
          list.append(renderScalarNode(sItem.item, true));
        } else {
          list.append(makeBdi(sliceChars(sItem.text, PROPERTY_CHIP_CHAR_CAP).text));
        }
      }
      dd.append(list);
    } else if (val.kind === "list") {
      const chips = doc.createElement("div");
      chips.className = "md-prop-chips";
      chips.tabIndex = -1;
      let shownCount = 0;
      let expandedChars = false;
      const chipNodes: Array<{ item: PropertyScalarItem; el: HTMLElement }> = [];

      const appendChip = (item: PropertyScalarItem) => {
        const chip = doc.createElement("span");
        chip.className = "md-prop-chip";
        chip.tabIndex = -1;
        chip.append(renderScalarNode(item, !expandedChars));
        chips.append(chip);
        chipNodes.push({ item, el: chip });
      };

      const initial = Math.min(val.items.length, PROPERTY_LIST_CHIP_CAP);
      for (let i = 0; i < initial; i++) appendChip(val.items[i]!);
      shownCount = initial;
      dd.append(chips);

      const hasTruncatedChip = val.items
        .slice(0, shownCount)
        .some(it => it.kind !== "none" && it.kind !== "tick" && it.text.length > PROPERTY_CHIP_CHAR_CAP);
      if (val.items.length > shownCount || hasTruncatedChip) {
        const remaining = val.items.length - shownCount;
        const moreBtn = makeMoreButton(remaining > 0 ? `${remaining} more` : "Show more");
        moreBtn.addEventListener("click", () => {
          if (!expandedChars) {
            expandedChars = true;
            for (const entryNode of chipNodes) {
              if (entryNode.item.kind !== "none" && entryNode.item.kind !== "tick" && entryNode.item.text.length > PROPERTY_CHIP_CHAR_CAP) {
                entryNode.el.textContent = "";
                entryNode.el.append(renderScalarNode(entryNode.item, false));
              }
            }
          }
          const firstNewIdx = shownCount;
          const nextEnd = Math.min(val.items.length, shownCount + PROPERTY_LIST_CHIP_STEP);
          for (let i = shownCount; i < nextEnd; i++) appendChip(val.items[i]!);
          shownCount = nextEnd;
          scheduleMeasureClamps();
          const left = val.items.length - shownCount;
          if (left <= 0) {
            moreBtn.hidden = true;
          } else {
            moreBtn.textContent = `${left} more`;
          }
          const firstNewChip = chipNodes[firstNewIdx]?.el;
          const focusTarget = firstNewChip?.querySelector<HTMLElement>("a.md-prop-link") ?? firstNewChip ?? chips;
          focusTarget.focus?.();
        });
        dd.append(moreBtn);
      }
    } else if (val.kind === "nested") {
      const clipped = sliceChars(val.text, PROPERTY_VALUE_CHAR_CAP);
      const pre = doc.createElement("pre");
      pre.className = "md-prop-code";
      const code = doc.createElement("code");
      code.className = "md-prop-clamped";
      const bdi = makeBdi(clipped.text);
      code.append(bdi);
      pre.append(code);
      dd.append(pre);

      const moreBtn = makeMoreButton("Show more");
      moreBtn.hidden = !clipped.truncated;
      const entryClamp = { el: code, btn: moreBtn, expanded: false };
      clampTargets.push(entryClamp);
      moreBtn.addEventListener("click", () => {
        entryClamp.expanded = true;
        bdi.textContent = val.text;
        code.classList.remove("md-prop-clamped");
        moreBtn.hidden = true;
        code.tabIndex = -1;
        code.focus?.();
      });
      dd.append(moreBtn);
    } else {
      const clipped = sliceChars(val.text, PROPERTY_VALUE_CHAR_CAP);
      const wrap = doc.createElement("div");
      wrap.className = "md-prop-text md-prop-clamped";
      const bdi = makeBdi(clipped.text);
      wrap.append(bdi);
      dd.append(wrap);

      const moreBtn = makeMoreButton("Show more");
      moreBtn.hidden = !clipped.truncated;
      const entryClamp = { el: wrap, btn: moreBtn, expanded: false };
      clampTargets.push(entryClamp);
      moreBtn.addEventListener("click", () => {
        entryClamp.expanded = true;
        bdi.textContent = val.text;
        wrap.classList.remove("md-prop-clamped");
        moreBtn.hidden = true;
        wrap.tabIndex = -1;
        wrap.focus?.();
      });
      dd.append(moreBtn);
    }

    row.append(dt, dd);
    return row;
  }

  function measureClamps(): void {
    for (const item of clampTargets) {
      if (item.expanded || !item.el.isConnected) continue;
      if (item.el.clientHeight === 0) continue;
      if (item.el.scrollHeight > item.el.clientHeight + 1) {
        item.btn.hidden = false;
      }
    }
    const canRange = typeof doc.createRange === "function";
    for (const chip of root.querySelectorAll<HTMLElement>(".md-prop-chip")) {
      const bdi = chip.querySelector("bdi");
      if (bdi === null) continue;
      let rects = bdi.getClientRects();
      if (canRange) {
        const range = doc.createRange();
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
  }

  function scheduleMeasureClamps(): void {
    if (win === null || typeof win.requestAnimationFrame !== "function") {
      measureClamps();
      return;
    }
    if (rafId !== null) return;
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      measureClamps();
    });
  }

  let propsSection: HTMLElement | null = null;

  if (frontmatterError !== null) {
    const section = doc.createElement("section");
    section.className = "md-props md-props-fault";
    section.dataset.role = "properties";
    section.dataset.fault = "true";

    const toggle = doc.createElement("button");
    toggle.type = "button";
    toggle.className = "md-props-toggle";
    toggle.dataset.role = "properties-toggle";
    toggle.setAttribute("aria-expanded", "true");
    const toggleLabel = doc.createElement("span");
    toggleLabel.textContent = "Properties";
    const toggleChev = doc.createElement("span");
    toggleChev.className = "md-props-chevron";
    toggleChev.setAttribute("aria-hidden", "true");
    toggleChev.textContent = "▾";
    toggle.append(toggleLabel, toggleChev);

    const faultBody = doc.createElement("div");
    faultBody.className = "md-props-body";

    const title = doc.createElement("p");
    title.className = "md-props-fault-title";
    title.textContent = "These properties could not be read.";

    const guidance = doc.createElement("p");
    guidance.className = "md-props-fault-guidance";
    guidance.textContent = canEdit
      ? "There is a mistake in the lines at the top of this note. Edit the note to correct it."
      : "There is a mistake in the lines at the top of this note.";

    const reason = doc.createElement("p");
    reason.className = "md-props-fault-reason";
    reason.append(makeBdi(plainPropertyText(frontmatterError)));

    faultBody.append(title, guidance, reason);

    const rawBlock = extractFrontmatterBlock(raw) ?? "";
    if (rawBlock !== "") {
      const lines = rawBlock.split("\n");
      const lineCapped = lines.length > PROPERTY_FAULT_LINE_CAP;
      const lineCut = lineCapped ? lines.slice(0, PROPERTY_FAULT_LINE_CAP).join("\n") : rawBlock;
      const charCut = sliceChars(lineCut, PROPERTY_VALUE_CHAR_CAP);
      const escapedCut = sliceChars(plainPropertyMultiline(charCut.text), PROPERTY_VALUE_CHAR_CAP);
      const capped = lineCapped || charCut.truncated || escapedCut.truncated;
      const shownRaw = capped ? escapedCut.text : plainPropertyMultiline(rawBlock);
      const fullRaw = plainPropertyMultiline(rawBlock);
      const pre = doc.createElement("pre");
      pre.className = "md-prop-code";
      const code = doc.createElement("code");
      const bdi = makeBdi(shownRaw);
      code.append(bdi);
      pre.append(code);
      faultBody.append(pre);

      if (capped) {
        const moreBtn = makeMoreButton("Show more");
        moreBtn.addEventListener("click", () => {
          bdi.textContent = fullRaw;
          moreBtn.hidden = true;
          pre.tabIndex = -1;
          pre.focus?.();
        });
        faultBody.append(moreBtn);
      }
    }

    let expanded = initialExpanded;
    const applyFaultFold = () => {
      toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      faultBody.hidden = !expanded;
      toggleChev.textContent = expanded ? "▾" : "▸";
    };
    applyFaultFold();
    toggle.addEventListener("click", () => {
      expanded = !expanded;
      applyFaultFold();
      if (parentOrigin !== null) {
        try {
          win?.parent?.postMessage({ atom: "show-properties", on: expanded }, parentOrigin);
        } catch {
          // ignore cross-frame post failure
        }
      }
    });

    section.append(toggle, faultBody);
    propsSection = section;
  } else if (entries.length > 0) {
    const section = doc.createElement("section");
    section.className = "md-props";
    section.dataset.role = "properties";

    const toggle = doc.createElement("button");
    toggle.type = "button";
    toggle.className = "md-props-toggle";
    toggle.dataset.role = "properties-toggle";
    toggle.setAttribute("aria-expanded", "true");
    const toggleLabel = doc.createElement("span");
    toggleLabel.textContent = "Properties";
    const toggleChev = doc.createElement("span");
    toggleChev.className = "md-props-chevron";
    toggleChev.setAttribute("aria-hidden", "true");
    toggleChev.textContent = "▾";
    toggle.append(toggleLabel, toggleChev);

    const bodyWrap = doc.createElement("div");
    bodyWrap.className = "md-props-body";

    const dl = doc.createElement("dl");
    dl.className = "md-props-list";
    dl.dataset.role = "properties-list";

    const showAllInitially = entries.length <= PROPERTIES_WHOLE_MAX;
    const initialCount = showAllInitially ? entries.length : PROPERTIES_PREVIEW_COUNT;
    for (let i = 0; i < initialCount; i++) {
      dl.append(renderEntryRow(entries[i]!));
    }
    bodyWrap.append(dl);

    if (!showAllInitially) {
      const moreCount = entries.length - PROPERTIES_PREVIEW_COUNT;
      const morePropsBtn = doc.createElement("button");
      morePropsBtn.type = "button";
      morePropsBtn.className = "md-props-more";
      morePropsBtn.dataset.role = "properties-more";
      morePropsBtn.textContent = `${moreCount} more`;
      morePropsBtn.addEventListener("click", () => {
        let firstNewRow: HTMLElement | null = null;
        for (let i = PROPERTIES_PREVIEW_COUNT; i < entries.length; i++) {
          const row = renderEntryRow(entries[i]!);
          if (firstNewRow === null) firstNewRow = row;
          dl.append(row);
        }
        morePropsBtn.hidden = true;
        scheduleMeasureClamps();
        if (firstNewRow !== null) {
          const dd = firstNewRow.querySelector("dd");
          const link = dd?.querySelector<HTMLElement>("a.md-prop-link, button:not([hidden])");
          const target = link ?? dd;
          if (target !== null && target !== undefined) {
            if (target === dd) target.tabIndex = -1;
            target.focus?.();
          }
        }
      });
      bodyWrap.append(morePropsBtn);
    }

    let expanded = initialExpanded;
    const applyPropsFold = () => {
      toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
      bodyWrap.hidden = !expanded;
      toggleLabel.textContent = expanded ? "Properties" : `Properties (${entries.length})`;
      toggleChev.textContent = expanded ? "▾" : "▸";
    };
    applyPropsFold();
    toggle.addEventListener("click", () => {
      expanded = !expanded;
      applyPropsFold();
      if (expanded) scheduleMeasureClamps();
      if (parentOrigin !== null) {
        try {
          win?.parent?.postMessage({ atom: "show-properties", on: expanded }, parentOrigin);
        } catch {
          // ignore cross-frame post failure
        }
      }
    });

    section.append(toggle, bodyWrap);
    propsSection = section;
  }

  const article = doc.createElement("article");
  article.className = "md-preview";
  article.dataset.role = "preview-content";

  let wikiLinks: WikiLinkNode[] = [];
  let wikiLinkByEl = new WeakMap<HTMLButtonElement, WikiLinkNode>();
  let lastPressedWikiLink: HTMLButtonElement | null = null;
  let lastPressedTag: HTMLButtonElement | null = null;
  let onParentMessage: ((event: MessageEvent) => void) | null = null;

  if (body.trim() === "") {
    if (entries.length === 0 && frontmatterError === null) {
      const empty = doc.createElement("p");
      empty.className = "md-empty";
      empty.textContent = "Empty note.";
      article.append(empty);
    }
  } else if (renderer === null) {
    article.textContent = body;
  } else {
    article.innerHTML = renderer.render(body);
    const taken = new Set<string>();
    for (const heading of article.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      const base = slugifyHeading(heading.textContent ?? "");
      let slug = base;
      let n = 2;
      while (taken.has(slug)) slug = `${base}-${n++}`;
      taken.add(slug);
      heading.id = `${HEADING_ID_PREFIX}${slug}`;
    }
    if (parentOrigin !== null) {
      const hydrated = hydrateWikiLinks(article, doc);
      wikiLinks = hydrated.links;
      wikiLinkByEl = hydrated.byElement;
    }
  }

  if (propsSection !== null) {
    root.append(linkBar, propsSection, article);
  } else {
    root.append(linkBar, article);
  }
  container.append(root);

  if (parentOrigin !== null && win !== null) {
    onParentMessage = (event: MessageEvent) => {
      if (event.source !== win.parent || event.origin !== parentOrigin) return;
      if (event.data?.atom === "compensate-scroll") {
        const delta = event.data.delta;
        if (typeof delta === "number" && Number.isFinite(delta) && delta > 0 && delta <= 200) {
          if (article.scrollTop > 0) article.scrollTop += delta;
          else if (doc.scrollingElement && doc.scrollingElement.scrollTop > 0) doc.scrollingElement.scrollTop += delta;
        }
        return;
      }
      if (event.data?.atom === "wiki-links") {
        const resolved = new Set<string>();
        if (Array.isArray(event.data.resolved)) {
          for (const item of event.data.resolved) {
            if (typeof item === "string") resolved.add(item);
          }
        }
        applyWikiLinksState(wikiLinks, resolved, event.data.complete === true);
        const supersedesResolved = new Set<string>();
        if (Array.isArray(event.data.supersedesResolved)) {
          for (const item of event.data.supersedesResolved) {
            if (typeof item === "string") supersedesResolved.add(item);
          }
        }
        for (const slot of supersedesSlots) {
          fillSupersedesSlot(slot, supersedesResolved.has(slot.key));
        }
        return;
      }
      if (event.data?.atom === "wiki-link-focus") {
        if (lastPressedWikiLink !== null && lastPressedWikiLink.isConnected) {
          lastPressedWikiLink.focus({ preventScroll: true });
        }
        return;
      }
      if (event.data?.atom === "tag-focus") {
        if (lastPressedTag !== null && lastPressedTag.isConnected) {
          lastPressedTag.focus({ preventScroll: true });
        }
      }
    };
    if (typeof win.addEventListener === "function") {
      win.addEventListener("message", onParentMessage);
    }
    if (wikiLinks.length > 0 || hasSupersedes) {
      try {
        win.parent?.postMessage({ atom: "wiki-links-wanted" }, parentOrigin);
      } catch {
        // ignore cross-frame post failure
      }
    }
  }

  if (propsSection !== null) {
    scheduleMeasureClamps();
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => scheduleMeasureClamps());
      resizeObserver.observe(propsSection);
    }
  }

  let lastClickedLink: HTMLAnchorElement | null = null;
  let currentLinkUrl = "";

  function closeLinkBar(restoreFocus: boolean): void {
    linkBar.hidden = true;
    currentLinkUrl = "";
    linkUrlInput.value = "";
    linkCopyBtn.textContent = "Copy";
    if (restoreFocus && lastClickedLink !== null && lastClickedLink.isConnected) {
      lastClickedLink.focus();
    }
    lastClickedLink = null;
  }

  function showExternalLinkBar(rawHref: string, sourceLink: HTMLAnchorElement): void {
    lastClickedLink = sourceLink;
    const formatted = formatDisplayLinkUrl(rawHref);
    if (!formatted.ok) {
      currentLinkUrl = "";
      linkPrompt.textContent = "This link is not a valid address.";
      linkUrlInput.value = "";
      linkUrlInput.hidden = true;
      linkCopyBtn.hidden = true;
      linkBar.hidden = false;
      linkCloseBtn.focus();
      return;
    }
    currentLinkUrl = formatted.href;
    linkPrompt.textContent = "This link goes to";
    linkUrlInput.value = formatted.href;
    linkUrlInput.hidden = false;
    linkCopyBtn.hidden = false;
    linkCopyBtn.textContent = "Copy";
    linkBar.hidden = false;
    linkCopyBtn.focus();
  }

  function showMissingSectionBar(sourceLink: HTMLAnchorElement): void {
    lastClickedLink = sourceLink;
    currentLinkUrl = "";
    linkPrompt.textContent = "This part of the note was not found.";
    linkUrlInput.value = "";
    linkUrlInput.hidden = true;
    linkCopyBtn.hidden = true;
    linkBar.hidden = false;
    linkCloseBtn.focus();
  }

  async function copyCurrentLink(): Promise<void> {
    if (!currentLinkUrl) return;
    linkUrlInput.focus();
    linkUrlInput.select();
    let copied = false;
    try {
      copied = typeof doc.execCommand === "function" && doc.execCommand("copy");
    } catch {
      copied = false;
    }
    if (!copied) {
      try {
        const clipboard = win?.navigator?.clipboard;
        if (clipboard && typeof clipboard.writeText === "function") {
          await clipboard.writeText(currentLinkUrl);
          copied = true;
        }
      } catch {
        copied = false;
      }
    }
    if (copied) {
      linkCopyBtn.textContent = "Copied";
    } else {
      linkUrlInput.focus();
      linkUrlInput.select();
      linkCopyBtn.textContent = "Selected";
    }
  }

  linkCopyBtn.addEventListener("click", () => void copyCurrentLink());
  linkCloseBtn.addEventListener("click", () => closeLinkBar(true));
  linkUrlInput.addEventListener("focus", () => linkUrlInput.select());
  linkBar.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeLinkBar(true);
    }
  });

  // Single root handler refusing navigation for every `<a>` inside the reader (including middle-click and ⌘-click)
  // and forwarding primary presses on hydrated wiki-link buttons to the shell.
  function handleRootLinkEvent(event: MouseEvent): void {
    const targetEl = event.target instanceof Element ? event.target : null;
    if (event.type === "click") {
      const wikiBtn = targetEl?.closest("button.md-wiki-link") as HTMLButtonElement | null;
      if (wikiBtn !== null && article.contains(wikiBtn)) {
        const entry = wikiLinkByEl.get(wikiBtn);
        if (entry === undefined) return;
        event.preventDefault();
        closeLinkBar(false);
        lastPressedWikiLink = wikiBtn;
        if (parentOrigin !== null) {
          try {
            win?.parent?.postMessage({ atom: "wiki-link-press", key: entry.key, name: entry.name }, parentOrigin);
          } catch {
            // ignore cross-frame post failure
          }
        }
        return;
      }
      const tagBtn = targetEl?.closest("button.md-prop-tag-chip") as HTMLButtonElement | null;
      if (tagBtn !== null && propsSection !== null && propsSection.contains(tagBtn)) {
        const tag = tagBtn.dataset.tag ?? "";
        if (tag === "") return;
        event.preventDefault();
        closeLinkBar(false);
        lastPressedTag = tagBtn;
        if (parentOrigin !== null) {
          try {
            win?.parent?.postMessage({ atom: "tag-press", tag }, parentOrigin);
          } catch {
            // ignore cross-frame post failure
          }
        }
        return;
      }
      const supersedesBtn = targetEl?.closest("button.md-prop-note-link") as HTMLButtonElement | null;
      if (supersedesBtn !== null && propsSection !== null && propsSection.contains(supersedesBtn)) {
        const key = supersedesBtn.dataset.supersedesKey ?? "";
        if (key === "") return;
        event.preventDefault();
        closeLinkBar(false);
        if (parentOrigin !== null) {
          try {
            win?.parent?.postMessage({ atom: "supersedes-press", key }, parentOrigin);
          } catch {
            // ignore cross-frame post failure
          }
        }
        return;
      }
    }
    const link = targetEl?.closest("a") as HTMLAnchorElement | null;
    if (link === null || !root.contains(link)) return;
    event.preventDefault();
    const href = link.getAttribute("href") ?? "";
    if (href === "") return;
    if (article.contains(link) && href.startsWith("#")) {
      let rawFrag = href.slice(1);
      try {
        rawFrag = decodeURIComponent(rawFrag);
      } catch {}
      const wantedId = rawFrag.startsWith(HEADING_ID_PREFIX) ? rawFrag : `${HEADING_ID_PREFIX}${slugifyHeading(rawFrag)}`;
      let headingTarget: HTMLElement | null = null;
      for (const h of article.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
        if (h.id === wantedId) {
          headingTarget = h as HTMLElement;
          break;
        }
      }
      if (headingTarget === null) {
        showMissingSectionBar(link);
        return;
      }
      closeLinkBar(false);
      headingTarget.tabIndex = -1;
      const reduced = Boolean(win?.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches);
      headingTarget.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
      headingTarget.focus({ preventScroll: true });
      return;
    }
    if (article.contains(link) || (link.classList.contains("md-prop-link") && !href.startsWith("#"))) {
      showExternalLinkBar(href, link);
    }
  }

  root.addEventListener("click", handleRootLinkEvent);
  root.addEventListener("auxclick", handleRootLinkEvent);

  return {
    dispose() {
      resizeObserver?.disconnect();
      resizeObserver = null;
      if (rafId !== null && win !== null && typeof win.cancelAnimationFrame === "function") {
        win.cancelAnimationFrame(rafId);
        rafId = null;
      }
      root.removeEventListener("click", handleRootLinkEvent);
      root.removeEventListener("auxclick", handleRootLinkEvent);
      if (onParentMessage !== null && win !== null) {
        if (typeof win.removeEventListener === "function") {
          win.removeEventListener("message", onParentMessage);
        }
        onParentMessage = null;
      }
      lastPressedWikiLink = null;
      lastPressedTag = null;
    },
  };
}
