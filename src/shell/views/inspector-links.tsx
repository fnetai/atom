// GR4, GR5, GR6 (d6): lazily loaded relations panel mounted below "More" in the Inspector.
// Mount position guarantees zero vertical shift for controls above when answers arrive.

import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useMemo, useRef } from "preact/hooks";
import { go } from "../address";
import { plainShown } from "../changing";
import { Button, List, Section } from "../ui/components";
import { Row } from "../ui/row";
import { saidWhen } from "../when";
import {
  duplicateNames,
  parentNameOf,
  PREVIEW_COUNT,
  splitOutgoingLinks,
  type BacklinkRow,
  type LinksSectionKey,
  type OutgoingLinkRow,
  type RelatedRow,
} from "./inspector-links-data";
import { useInspectorLinks } from "./inspector-links-load";

export interface InspectorLinksProps {
  atomId: string;
  onSupersedesLinks?: (atomId: string, map: ReadonlyMap<string, { id: string; name: string }>) => void;
}

function joinDetail(parts: readonly ComponentChildren[]): ComponentChildren | undefined {
  const kept = parts.filter(part => part !== null && part !== undefined && part !== false && part !== "");
  if (kept.length === 0) return undefined;
  return kept.map((part, idx) => (
    <Fragment key={idx}>
      {idx > 0 ? " · " : null}
      {part}
    </Fragment>
  ));
}

function LinksSection({
  headingId,
  title,
  expanded,
  hasMoreControl,
  showMoreNote,
  expandFailed,
  onToggle,
  onRetryExpand,
  sectionRef,
  children,
}: {
  headingId: string;
  title: string;
  expanded: boolean;
  hasMoreControl: boolean;
  showMoreNote: boolean;
  expandFailed: boolean;
  onToggle: () => void;
  onRetryExpand: () => void;
  sectionRef: (el: HTMLDivElement | null) => void;
  children: ComponentChildren;
}) {
  return (
    <div ref={sectionRef}>
      <Section id={headingId} title={title}>
        <List labelledby={headingId}>{children}</List>
        {expandFailed ? (
          <div class="links-status-row" role="status">
            <span class="links-status-text">Could not load links.</span>
            <Button kind="quiet" onClick={onRetryExpand}>
              Try again
            </Button>
          </div>
        ) : hasMoreControl ? (
          <div class="links-more">
            <Button kind="quiet" expanded={expanded} onClick={onToggle}>
              {expanded ? "Show fewer" : "Show all"}
            </Button>
          </div>
        ) : null}
        {showMoreNote ? <p class="links-more-note">More exist than are shown here.</p> : null}
      </Section>
    </div>
  );
}

export function InspectorLinks({ atomId, onSupersedesLinks }: InspectorLinksProps) {
  const {
    view,
    expanded,
    pendingFocusSection,
    clearPendingFocus,
    retryMissing,
    expandSection,
    collapseSection,
  } = useInspectorLinks(atomId);
  const sectionRefs = useRef<Partial<Record<LinksSectionKey, HTMLDivElement | null>>>({});

  useEffect(() => {
    if (pendingFocusSection === null || !expanded[pendingFocusSection]) return;
    const rows = sectionRefs.current[pendingFocusSection]?.querySelectorAll<HTMLElement>("button.row");
    const target = rows?.[PREVIEW_COUNT];
    if (target) {
      clearPendingFocus();
      target.focus({ preventScroll: true });
    }
  }, [atomId, pendingFocusSection, expanded.replacedBy, expanded.takesPlaceOf, expanded.links, expanded.backlinks, expanded.related, view]);

  const active = view !== null && view.committed ? view : null;

  const { takesPlaceOf, linksTo, supersedesByKey } = useMemo(
    () => splitOutgoingLinks(active?.links.items ?? []),
    [active],
  );

  useEffect(() => {
    if (onSupersedesLinks === undefined) return;
    const map = new Map<string, { id: string; name: string }>();
    for (const [key, row] of supersedesByKey) map.set(key, { id: row.id, name: row.name });
    onSupersedesLinks(atomId, map);
  }, [atomId, onSupersedesLinks, supersedesByKey]);

  const shownReplacedBy = useMemo<BacklinkRow[]>(
    () =>
      active === null
        ? []
        : expanded.replacedBy
          ? active.replacedBy.items
          : active.replacedBy.items.slice(0, PREVIEW_COUNT),
    [active, expanded.replacedBy],
  );
  const shownTakesPlaceOf = useMemo<OutgoingLinkRow[]>(
    () => (expanded.takesPlaceOf ? takesPlaceOf : takesPlaceOf.slice(0, PREVIEW_COUNT)),
    [takesPlaceOf, expanded.takesPlaceOf],
  );
  const shownLinks = useMemo<OutgoingLinkRow[]>(
    () => (expanded.links ? linksTo : linksTo.slice(0, PREVIEW_COUNT)),
    [linksTo, expanded.links],
  );
  const replacedByIds = useMemo(() => {
    if (active === null || !active.replacedBy.hasLoaded) return new Set<string>();
    return new Set(active.replacedBy.items.map(row => row.id));
  }, [active]);
  const linkedFromItems = useMemo<BacklinkRow[]>(
    () =>
      active === null
        ? []
        : active.backlinks.items.filter(row => row.kind !== "supersedes" && !replacedByIds.has(row.id)),
    [active, replacedByIds],
  );
  const shownBacklinks = useMemo<BacklinkRow[]>(
    () => (expanded.backlinks ? linkedFromItems : linkedFromItems.slice(0, PREVIEW_COUNT)),
    [linkedFromItems, expanded.backlinks],
  );
  const shownRelated = useMemo<RelatedRow[]>(
    () =>
      active === null ? [] : expanded.related ? active.related.items : active.related.items.slice(0, PREVIEW_COUNT),
    [active, expanded.related],
  );

  const replacedByDupes = useMemo(() => duplicateNames(shownReplacedBy), [shownReplacedBy]);
  const backlinkDupes = useMemo(() => duplicateNames(shownBacklinks), [shownBacklinks]);
  const relatedDupes = useMemo(() => duplicateNames(shownRelated), [shownRelated]);

  if (view === null) return null;
  if (!view.committed) {
    if (!view.loadingHint) return null;
    return (
      <div class="inspector-links" data-links-for={atomId}>
        <p class="links-status" role="status">
          Loading links…
        </p>
      </div>
    );
  }

  const hasReplacedBy = view.replacedBy.hasLoaded && view.replacedBy.items.length > 0;
  const hasTakesPlaceOf = view.links.hasLoaded && takesPlaceOf.length > 0;
  const hasLinks = view.links.hasLoaded && linksTo.length > 0;
  const hasBacklinks = view.backlinks.hasLoaded && linkedFromItems.length > 0;
  const hasRelated = view.related.hasLoaded && view.related.items.length > 0;
  const hasAny = hasReplacedBy || hasTakesPlaceOf || hasLinks || hasBacklinks || hasRelated;
  const catchingUp =
    (view.replacedBy.hasLoaded && view.replacedBy.catchingUp) ||
    (view.links.hasLoaded && view.links.catchingUp) ||
    (view.backlinks.hasLoaded && view.backlinks.catchingUp) ||
    (view.related.hasLoaded && view.related.catchingUp);
  const hasFailed =
    (!view.replacedBy.hasLoaded && view.replacedBy.status === "failed") ||
    (!view.links.hasLoaded && view.links.status === "failed") ||
    (!view.backlinks.hasLoaded && view.backlinks.status === "failed") ||
    (!view.related.hasLoaded && view.related.status === "failed");

  if (!hasAny && !catchingUp && !hasFailed) return null;

  return (
    <div class="inspector-links" data-links-for={atomId}>
      {hasReplacedBy ? (
        <LinksSection
          headingId={`inspector-replaced-by-${atomId}`}
          title="Replaced by"
          expanded={expanded.replacedBy}
          hasMoreControl={view.replacedBy.items.length > PREVIEW_COUNT || view.replacedBy.more}
          showMoreNote={expanded.replacedBy && view.replacedBy.more}
          expandFailed={view.replacedBy.expandFailed}
          onToggle={() => (expanded.replacedBy ? collapseSection("replacedBy") : expandSection("replacedBy"))}
          onRetryExpand={() => expandSection("replacedBy")}
          sectionRef={el => {
            sectionRefs.current.replacedBy = el;
          }}
        >
          {shownReplacedBy.map(item => {
            const parent = replacedByDupes.has(item.name) ? parentNameOf(item.names) : null;
            return (
              <Row
                key={item.id}
                title={<bdi dir="auto">{plainShown(item.name)}</bdi>}
                detail={joinDetail([
                  parent !== null ? <bdi dir="auto">{plainShown(parent)}</bdi> : null,
                  saidWhen(item.updated_at),
                ])}
                chevron
                onClick={() => go({ place: "atoms", id: item.id })}
              />
            );
          })}
        </LinksSection>
      ) : null}

      {hasTakesPlaceOf ? (
        <LinksSection
          headingId={`inspector-takes-place-of-${atomId}`}
          title="Takes the place of"
          expanded={expanded.takesPlaceOf}
          hasMoreControl={takesPlaceOf.length > PREVIEW_COUNT}
          showMoreNote={false}
          expandFailed={false}
          onToggle={() => (expanded.takesPlaceOf ? collapseSection("takesPlaceOf") : expandSection("takesPlaceOf"))}
          onRetryExpand={() => expandSection("takesPlaceOf")}
          sectionRef={el => {
            sectionRefs.current.takesPlaceOf = el;
          }}
        >
          {shownTakesPlaceOf.map(item => {
            const parent = item.names ? parentNameOf(item.names) : null;
            return (
              <Row
                key={item.id}
                title={<bdi dir="auto">{plainShown(item.name)}</bdi>}
                detail={parent !== null ? <bdi dir="auto">{plainShown(parent)}</bdi> : undefined}
                chevron
                onClick={() => go({ place: "atoms", id: item.id })}
              />
            );
          })}
        </LinksSection>
      ) : null}

      {hasLinks ? (
        <LinksSection
          headingId={`inspector-links-to-${atomId}`}
          title="Links to"
          expanded={expanded.links}
          hasMoreControl={linksTo.length > PREVIEW_COUNT || view.links.more}
          showMoreNote={expanded.links && view.links.more}
          expandFailed={false}
          onToggle={() => (expanded.links ? collapseSection("links") : expandSection("links"))}
          onRetryExpand={() => expandSection("links")}
          sectionRef={el => {
            sectionRefs.current.links = el;
          }}
        >
          {shownLinks.map(item => (
            <Row
              key={item.id}
              title={<bdi dir="auto">{plainShown(item.name)}</bdi>}
              detail={item.kind === "quote" ? "Mentioned by title" : item.kind === "trigger" ? "Triggers" : undefined}
              chevron
              onClick={() => go({ place: "atoms", id: item.id })}
            />
          ))}
        </LinksSection>
      ) : null}

      {hasBacklinks ? (
        <LinksSection
          headingId={`inspector-linked-from-${atomId}`}
          title="Linked from"
          expanded={expanded.backlinks}
          hasMoreControl={linkedFromItems.length > PREVIEW_COUNT || view.backlinks.more}
          showMoreNote={expanded.backlinks && view.backlinks.more}
          expandFailed={view.backlinks.expandFailed}
          onToggle={() => (expanded.backlinks ? collapseSection("backlinks") : expandSection("backlinks"))}
          onRetryExpand={() => expandSection("backlinks")}
          sectionRef={el => {
            sectionRefs.current.backlinks = el;
          }}
        >
          {shownBacklinks.map(item => {
            const parent = backlinkDupes.has(item.name) ? parentNameOf(item.names) : null;
            return (
              <Row
                key={item.id}
                title={<bdi dir="auto">{plainShown(item.name)}</bdi>}
                detail={joinDetail([
                  item.kind === "quote" ? "Mentioned by title" : item.kind === "trigger" ? "Triggered by" : null,
                  parent !== null ? <bdi dir="auto">{plainShown(parent)}</bdi> : null,
                  saidWhen(item.updated_at),
                ])}
                chevron
                onClick={() => go({ place: "atoms", id: item.id })}
              />
            );
          })}
        </LinksSection>
      ) : null}

      {hasRelated ? (
        <LinksSection
          headingId={`inspector-related-${atomId}`}
          title="Related"
          expanded={expanded.related}
          hasMoreControl={view.related.items.length > PREVIEW_COUNT || view.related.more}
          showMoreNote={expanded.related && view.related.more}
          expandFailed={view.related.expandFailed}
          onToggle={() => (expanded.related ? collapseSection("related") : expandSection("related"))}
          onRetryExpand={() => expandSection("related")}
          sectionRef={el => {
            sectionRefs.current.related = el;
          }}
        >
          {shownRelated.map(item => {
            const parent = relatedDupes.has(item.name) ? parentNameOf(item.names) : null;
            return (
              <Row
                key={item.id}
                title={<bdi dir="auto">{plainShown(item.name)}</bdi>}
                detail={joinDetail([
                  item.why === "shares tag" && typeof item.tag === "string" && item.tag !== "" ? (
                    <>
                      Both tagged “<bdi dir="auto">{plainShown(item.tag)}</bdi>”
                    </>
                  ) : item.via ? (
                    <>
                      Via <bdi dir="auto">{plainShown(item.via.name)}</bdi>
                    </>
                  ) : null,
                  parent !== null ? <bdi dir="auto">{plainShown(parent)}</bdi> : null,
                ])}
                chevron
                onClick={() => go({ place: "atoms", id: item.id })}
              />
            );
          })}
        </LinksSection>
      ) : null}

      {catchingUp ? (
        <p class="links-status" role="status">
          Still catching up on older links.
        </p>
      ) : null}

      {hasFailed ? (
        <div class="links-status-row" role="status">
          <span class="links-status-text">{hasAny ? "Some links could not be loaded." : "Could not load links."}</span>
          <Button kind="quiet" onClick={retryMissing}>
            Try again
          </Button>
        </div>
      ) : null}
    </div>
  );
}
