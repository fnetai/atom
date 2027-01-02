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
  type BacklinkRow,
  type OutgoingLinkRow,
  type RelatedRow,
  type SlotKey,
} from "./inspector-links-data";
import { useInspectorLinks } from "./inspector-links-load";

export interface InspectorLinksProps {
  atomId: string;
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

export function InspectorLinks({ atomId }: InspectorLinksProps) {
  const {
    view,
    expanded,
    pendingFocusSection,
    clearPendingFocus,
    retryMissing,
    expandSection,
    collapseSection,
  } = useInspectorLinks(atomId);
  const sectionRefs = useRef<Partial<Record<SlotKey, HTMLDivElement | null>>>({});

  useEffect(() => {
    if (pendingFocusSection === null || !expanded[pendingFocusSection]) return;
    const rows = sectionRefs.current[pendingFocusSection]?.querySelectorAll<HTMLElement>("button.row");
    const target = rows?.[PREVIEW_COUNT];
    if (target) {
      clearPendingFocus();
      target.focus({ preventScroll: true });
    }
  }, [atomId, pendingFocusSection, expanded.links, expanded.backlinks, expanded.related, view]);

  const active = view !== null && view.committed ? view : null;

  const shownLinks = useMemo<OutgoingLinkRow[]>(
    () => (active === null ? [] : expanded.links ? active.links.items : active.links.items.slice(0, PREVIEW_COUNT)),
    [active, expanded.links],
  );
  const shownBacklinks = useMemo<BacklinkRow[]>(
    () =>
      active === null
        ? []
        : expanded.backlinks
          ? active.backlinks.items
          : active.backlinks.items.slice(0, PREVIEW_COUNT),
    [active, expanded.backlinks],
  );
  const shownRelated = useMemo<RelatedRow[]>(
    () =>
      active === null ? [] : expanded.related ? active.related.items : active.related.items.slice(0, PREVIEW_COUNT),
    [active, expanded.related],
  );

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

  const hasLinks = view.links.hasLoaded && view.links.items.length > 0;
  const hasBacklinks = view.backlinks.hasLoaded && view.backlinks.items.length > 0;
  const hasRelated = view.related.hasLoaded && view.related.items.length > 0;
  const hasAny = hasLinks || hasBacklinks || hasRelated;
  const catchingUp =
    (view.links.hasLoaded && view.links.catchingUp) ||
    (view.backlinks.hasLoaded && view.backlinks.catchingUp) ||
    (view.related.hasLoaded && view.related.catchingUp);
  const hasFailed =
    (!view.links.hasLoaded && view.links.status === "failed") ||
    (!view.backlinks.hasLoaded && view.backlinks.status === "failed") ||
    (!view.related.hasLoaded && view.related.status === "failed");

  if (!hasAny && !catchingUp && !hasFailed) return null;

  return (
    <div class="inspector-links" data-links-for={atomId}>
      {hasLinks ? (
        <LinksSection
          headingId={`inspector-links-to-${atomId}`}
          title="Links to"
          expanded={expanded.links}
          hasMoreControl={view.links.items.length > PREVIEW_COUNT || view.links.more}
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
              detail={item.kind === "trigger" ? "Triggers" : undefined}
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
          hasMoreControl={view.backlinks.items.length > PREVIEW_COUNT || view.backlinks.more}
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
                  item.kind === "trigger" ? "Triggered by" : null,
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
