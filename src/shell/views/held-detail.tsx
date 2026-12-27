// AG14 ("What people see"): opened agent request detail (`/waiting/<id>`), lazily loaded with Waiting.
// Renders Atom's own words, W3-filtered touched items/diff/params, delete consequence line,
// isolated agent reason ("<Agent> says") after Atom's words, sticky bottom thumb-reach actions,
// one-press passkey-prefetched A27 confirmation for deletes (with password fallback, never naming
// Touch ID or Face ID), and quiet "Stop <Agent>…" confirmation sheet (focus on Cancel).

import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { canGoBackTo, replacePath, show, syncDocumentTitle, up } from "../address";
import { api } from "../api";
import { activeAsk, activeAskGone, answerError, asksList, isHeldCall, waitingId, type HeldCallItem, type HeldTouchAtom, type HeldTouchDiff, type HeldTouchPair } from "../asks";
import { fetchAskById, removeAgentCallsLocal } from "../asks-more";
import { announce, plainShown } from "../announce";
import { submitHeldCallAnswer } from "../held-answer";
import { escapeWireJson } from "../../shared/shown";
import { FILE_META_KEYS, heldAtomLabel, heldCallSentence, heldCallSentenceParts, isDefaultCreateFileField } from "../held-copy";
import { isFolder, kindLabelOf as atomKindLabel } from "../kinds";
import { focusViewTitle, nextSurvivingId } from "../live";
import { remoteSignOut } from "../session";
import { me, openFind } from "../state";
import { Banner, Button, DocumentIcon, FolderIcon, LiveBanner, Pane, TopBar, Waiting as Spinner } from "../ui/components";
import { AgentIcon } from "../ui/agent-icon";
import { Field } from "../ui/field";
import { KeyValue } from "../ui/key-value";
import { sideBar } from "../ui/layout";
import { DetailPane } from "../ui/detail-pane";
import { Sheet } from "../ui/sheet";
import { listMyWays } from "../vault-data";
import { heldCallPrimaryLabel, heldDeleteConsequence, WAITING_WORDS } from "../waiting-words";
import { getPasskeyResponse, webAuthnSupported, type RequestOptionsJson } from "../webauthn";
import { saidUntilFully, saidWhenFully } from "../when-fully";
import { asWords } from "../wording";
import { said } from "../words";

/** Prefetched passkey challenges stay fresh for 4 min (server TTL is 5 min). */
const PASSKEY_FRESH_MS = 4 * 60_000;
/** Defensive display cap on an agent's reason on the detail page (AG9 caps at 200 code points). */
const REASON_SHOWN_MAX = 200;

function capReason(text: string): string {
  let n = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    if (n >= REASON_SHOWN_MAX) return `${text.slice(0, i)}…`;
    n++;
    i += step;
  }
  return text;
}

/** Front-view display bounds before moving overflow behind More. */
const FRONT_TEXT_MAX_CHARS = 2000;
const FRONT_TEXT_MAX_LINES = 24;
const FRONT_FIELD_MAX_CHARS = 300;
const FRONT_PREVIEW_CHARS = 800;
const FRONT_PREVIEW_LINES = 12;
const PLAIN_FRONT_KEYS = new Set(["name", "title", "description", "label", "summary"]);
const BINARY_KEYS = new Set(["bytes", "data_b64", "archive"]);
const BINARY_CT_EXACT = new Set(["application/octet-stream", "application/pdf", "application/gzip", "application/zip", "application/wasm"]);
const BINARY_CTRL_RE = /[\u0000-\u0008\u000e-\u001f]/;

const INVISIBLE_RE = /[\u00ad\u200b-\u200d\u2060]|[\u{E0000}-\u{E007F}]/gu;
const SPACE_OR_INVISIBLE_RE = /[\s\u00ad\u200b-\u200d\u2060]|[\u{E0000}-\u{E007F}]/gu;

function markInvisibles(s: string): string {
  return plainShown(s).replace(INVISIBLE_RE, ch => `\u2039U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}\u203a`);
}

function stripSpaceAndInvisibles(s: string): string {
  return s.replace(SPACE_OR_INVISIBLE_RE, "");
}

function sliceAroundDiff(a: string, b: string, max: number): { before: string; after: string } {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  const from = Math.max(0, start - 60);
  const clip = (s: string) => {
    const end = from + max;
    const part = s.slice(from, end);
    return `${from > 0 ? "…" : ""}${part}${end < s.length ? "…" : ""}`;
  };
  return { before: clip(a), after: clip(b) };
}

/** Preserves real line breaks while sanitizing control and BiDi characters on each line. */
function multilineShown(s: string): string {
  return s.split(/\r\n|\n/).map(markInvisibles).join("\n");
}

function splitLinesForDiff(s: string): string[] {
  const lines = s.split(/\r\n|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function boundTextPreview(s: string): string {
  const lines = splitLinesForDiff(s).slice(0, FRONT_PREVIEW_LINES);
  const joined = lines.join("\n");
  if (joined.length > FRONT_PREVIEW_CHARS) return `${joined.slice(0, FRONT_PREVIEW_CHARS)}…`;
  return splitLinesForDiff(s).length > FRONT_PREVIEW_LINES || s.length > FRONT_PREVIEW_CHARS ? `${joined}…` : joined;
}

function isBinaryText(s: string): boolean {
  return BINARY_CTRL_RE.test(s);
}

function isBinaryContentType(ct: string | undefined): boolean {
  if (!ct) return false;
  const low = ct.trim().toLowerCase().split(";")[0]!.trim();
  return low.startsWith("image/") || low.startsWith("audio/") || low.startsWith("video/") || low.startsWith("font/") || BINARY_CT_EXACT.has(low);
}

function rawDocOf(item: HeldCallItem): Record<string, unknown> | null {
  const args = item.touch.request?.args;
  if (!args || typeof args.doc !== "object" || args.doc === null || Array.isArray(args.doc)) return null;
  return args.doc as Record<string, unknown>;
}

function isObjectValue(rawDoc: Record<string, unknown> | null, key: string): boolean {
  if (rawDoc === null || !Object.hasOwn(rawDoc, key)) return false;
  const v = rawDoc[key];
  return typeof v === "object" && v !== null;
}

function PathLine({ steps, truncated, myDir }: { steps: readonly HeldTouchAtom[]; truncated?: boolean; myDir?: string | null }) {
  return (
    <>
      {truncated ? (
        <>
          <span class="held-path-step">…</span>
          <span class="held-path-sep" aria-hidden="true">›</span>
        </>
      ) : null}
      {steps.map((step, i) => (
        <span class="held-path-item" key={step.id}>
          {i > 0 ? <span class="held-path-sep" aria-hidden="true">›</span> : null}
          <span class="held-path-step">
            <bdi dir="auto">{plainShown(heldAtomLabel(step, myDir))}</bdi>
          </span>
        </span>
      ))}
    </>
  );
}

function AtomPill({ atom, fallback }: { atom?: { id: string; name: string; type: string }; fallback: string }) {
  if (!atom) return <span class="held-muted">{fallback}</span>;
  const label = heldAtomLabel(atom, me.value?.directory);
  return (
    <span class="held-atom-ref">
      {isFolder(atom) ? <FolderIcon /> : <DocumentIcon />}
      <bdi dir="auto">{plainShown(label)}</bdi>
    </span>
  );
}

function HeldSentence({ item, myDir }: { item: HeldCallItem; myDir?: string | null }) {
  const p = heldCallSentenceParts(item, myDir);
  return (
    <>
      <bdi dir="auto">{plainShown(p.who)}</bdi> {p.verb}{" "}
      {p.target !== undefined ? (
        <>
          “<bdi dir="auto">{plainShown(p.target)}</bdi>”
        </>
      ) : (
        p.fallback
      )}
      {p.suffix ? ` ${p.suffix}` : ""}
    </>
  );
}

function kindLabelOf(typeName: string): string {
  const friendly = atomKindLabel({ id: "", name: "", type: typeName });
  if (friendly !== "Document" || typeName === "atom") return friendly;
  return asWords(typeName);
}

function PairsBlock({ label, pairs, more }: { label: string; pairs: HeldTouchPair[]; more?: boolean }) {
  if (pairs.length === 0) return null;
  return (
    <div class="held-subblock">
      <p class="held-label">{label}</p>
      <KeyValue
        look="compact"
        entries={pairs.map(p => ({
          key: p.key,
          labelContent: <bdi dir="auto">{plainShown(asWords(p.key))}</bdi>,
          value: <bdi dir="auto">{plainShown(p.value)}</bdi>,
        }))}
      />
      {more ? <p class="held-muted">{WAITING_WORDS.andMoreFields}</p> : null}
    </div>
  );
}

function TextDiffBlock({ before, after }: { before?: string; after?: string }): { node: ComponentChildren; tooLong: boolean } {
  const hasBefore = before !== undefined;
  const hasAfter = after !== undefined;

  if (hasBefore && hasAfter) {
    const onlyInvisible = before !== after && stripSpaceAndInvisibles(before) === stripSpaceAndInvisibles(after);
    const bLines = splitLinesForDiff(before);
    const aLines = splitLinesForDiff(after);
    let pre = 0;
    while (pre < bLines.length && pre < aLines.length && bLines[pre] === aLines[pre]) pre++;
    let suf = 0;
    while (pre + suf < bLines.length && pre + suf < aLines.length && bLines[bLines.length - 1 - suf] === aLines[aLines.length - 1 - suf]) suf++;
    const bMid = bLines.slice(pre, bLines.length - suf);
    const aMid = aLines.slice(pre, aLines.length - suf);
    const rawTooLong = before.length > FRONT_TEXT_MAX_CHARS || after.length > FRONT_TEXT_MAX_CHARS;

    if (bMid.length === 0 && aMid.length === 0) {
      return {
        tooLong: rawTooLong,
        node: (
          <div class="held-text-diff">
            {onlyInvisible ? <p class="held-more-note">{WAITING_WORDS.onlyInvisibleChange}</p> : null}
            <div class="held-text-before"><bdi dir="auto">{multilineShown(rawTooLong ? boundTextPreview(before) : before)}</bdi></div>
            <div class="held-text-after" dir="auto">{multilineShown(rawTooLong ? boundTextPreview(after) : after)}</div>
          </div>
        ),
      };
    }

    const leadTrunc = pre > 1;
    const leadCtx = pre > 0 ? bLines[pre - 1]! : null;
    const trailCtx = suf > 0 ? bLines[bLines.length - suf]! : null;
    const trailTrunc = suf > 1;
    const linesTooMany = bMid.length + aMid.length > FRONT_TEXT_MAX_LINES;
    const bShown = linesTooMany ? bMid.slice(0, Math.ceil(FRONT_TEXT_MAX_LINES / 2)) : bMid;
    const aShown = linesTooMany ? aMid.slice(0, Math.floor(FRONT_TEXT_MAX_LINES / 2)) : aMid;
    const singleLong = bShown.length === 1 && aShown.length === 1 && (bShown[0]!.length > FRONT_PREVIEW_CHARS || aShown[0]!.length > FRONT_PREVIEW_CHARS);
    const sliced = singleLong ? sliceAroundDiff(bShown[0]!, aShown[0]!, FRONT_PREVIEW_CHARS) : null;
    const clippedMid = linesTooMany || singleLong || bShown.some(l => l.length > FRONT_PREVIEW_CHARS) || aShown.some(l => l.length > FRONT_PREVIEW_CHARS);

    return {
      tooLong: rawTooLong || clippedMid,
      node: (
        <div class="held-text-diff">
          {onlyInvisible ? <p class="held-more-note">{WAITING_WORDS.onlyInvisibleChange}</p> : null}
          {leadTrunc ? <div class="held-text-ctx" aria-hidden="true">…</div> : null}
          {leadCtx !== null ? <div class="held-text-ctx" dir="auto">{markInvisibles(leadCtx)}</div> : null}
          {sliced !== null ? (
            <>
              <div class="held-text-before">
                <span class="held-diff-sign" aria-hidden="true">−</span>
                <bdi dir="auto">{markInvisibles(sliced.before)}</bdi>
              </div>
              <div class="held-text-after">
                <span class="held-diff-sign" aria-hidden="true">+</span>
                <bdi dir="auto">{markInvisibles(sliced.after)}</bdi>
              </div>
            </>
          ) : (
            <>
              {bShown.map((line, i) => (
                <div class="held-text-before" key={`b${i}`}>
                  <span class="held-diff-sign" aria-hidden="true">−</span>
                  <bdi dir="auto">{markInvisibles(line.length > FRONT_PREVIEW_CHARS ? `${line.slice(0, FRONT_PREVIEW_CHARS)}…` : line)}</bdi>
                </div>
              ))}
              {aShown.map((line, i) => (
                <div class="held-text-after" key={`a${i}`}>
                  <span class="held-diff-sign" aria-hidden="true">+</span>
                  <bdi dir="auto">{markInvisibles(line.length > FRONT_PREVIEW_CHARS ? `${line.slice(0, FRONT_PREVIEW_CHARS)}…` : line)}</bdi>
                </div>
              ))}
            </>
          )}
          {linesTooMany ? <div class="held-text-ctx" aria-hidden="true">…</div> : null}
          {trailCtx !== null ? <div class="held-text-ctx" dir="auto">{markInvisibles(trailCtx)}</div> : null}
          {trailTrunc ? <div class="held-text-ctx" aria-hidden="true">…</div> : null}
        </div>
      ),
    };
  }

  const rawTooLong = (hasBefore && before.length > FRONT_TEXT_MAX_CHARS) || (hasAfter && after.length > FRONT_TEXT_MAX_CHARS);
  return {
    tooLong: rawTooLong,
    node: (
      <div class="held-text-diff">
        {hasBefore ? <div class="held-text-before"><bdi dir="auto">{multilineShown(rawTooLong ? boundTextPreview(before) : before)}</bdi></div> : null}
        {hasAfter ? <div class="held-text-after" dir="auto">{multilineShown(rawTooLong ? boundTextPreview(after) : after)}</div> : null}
      </div>
    ),
  };
}

function TouchSummary({ item }: { item: HeldCallItem }) {
  const t = item.touch;
  const myDir = me.value?.directory;
  const rawDoc = rawDocOf(item);
  if (item.action === "delete") {
    const items = t.items ?? [];
    const desc = t.descendants ?? 0;
    const extraCount = Math.max(0, desc - items.length);
    return (
      <div class="held-touch">
        <div class="held-touch-head">
          <AtomPill atom={t.atom} fallback={WAITING_WORDS.unreadableAtom} />
          {t.path && t.path.length > 0 ? (
            <p class="held-path">
              <PathLine steps={t.path} truncated={t.path_more} myDir={myDir} />
            </p>
          ) : null}
        </div>
        {items.length > 0 ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.insideLabel}</p>
            <ul class="held-touch-list">
              {items.map(child => (
                <li class="held-touch-item" key={child.id}>
                  <AtomPill atom={child} fallback={WAITING_WORDS.unreadableAtom} />
                </li>
              ))}
            </ul>
            {t.descendants_more ? (
              <p class="held-muted">{desc >= 10_000 ? WAITING_WORDS.andMoreThanCap : WAITING_WORDS.andMore(extraCount || desc)}</p>
            ) : extraCount > 0 ? (
              <p class="held-muted">{WAITING_WORDS.andMore(extraCount)}</p>
            ) : null}
          </div>
        ) : desc > 0 || t.descendants_more ? (
          <p class="held-muted">{t.descendants_more && desc >= 10_000 ? WAITING_WORDS.andMoreThanCap : WAITING_WORDS.andMore(desc)}</p>
        ) : null}
        <p class="held-consequence">{heldDeleteConsequence(item)}</p>
      </div>
    );
  }

  if (item.action === "move") {
    return (
      <div class="held-touch">
        <div class="held-touch-head">
          <AtomPill atom={t.atom} fallback={WAITING_WORDS.unreadableAtom} />
          {t.path && t.path.length > 0 ? (
            <p class="held-path">
              <PathLine steps={t.path} truncated={t.path_more} myDir={myDir} />
            </p>
          ) : null}
        </div>
        <KeyValue
          look="compact"
          entries={[
            {
              key: "from",
              label: WAITING_WORDS.fromPlace,
              value: t.from_path && t.from_path.length > 0 ? <PathLine steps={t.from_path} truncated={t.from_path_more} myDir={myDir} /> : <AtomPill atom={t.from} fallback={WAITING_WORDS.unreadablePlace} />,
            },
            {
              key: "to",
              label: WAITING_WORDS.toPlace,
              value: t.to_path && t.to_path.length > 0 ? <PathLine steps={t.to_path} truncated={t.to_path_more} myDir={myDir} /> : <AtomPill atom={t.to} fallback={WAITING_WORDS.unreadablePlace} />,
            },
          ]}
        />
      </div>
    );
  }

  if (item.action === "create" && t.copy) {
    const desc = t.descendants ?? 0;
    return (
      <div class="held-touch">
        <div class="held-touch-head">
          <AtomPill atom={t.source} fallback={WAITING_WORDS.unreadableAtom} />
        </div>
        <KeyValue
          look="compact"
          entries={[
            {
              key: "from",
              label: WAITING_WORDS.fromPlace,
              value:
                t.source_path && t.source_path.length > 0 ? (
                  <PathLine steps={t.source_path} truncated={t.source_path_more} myDir={myDir} />
                ) : (
                  <AtomPill atom={undefined} fallback={WAITING_WORDS.unreadablePlace} />
                ),
            },
            {
              key: "to",
              label: WAITING_WORDS.toPlace,
              value:
                t.path && t.path.length > 0 ? (
                  <PathLine steps={t.path} truncated={t.path_more} myDir={myDir} />
                ) : (
                  <AtomPill atom={t.parent} fallback={WAITING_WORDS.unreadablePlace} />
                ),
            },
            t.name ? { key: "name", label: WAITING_WORDS.newNameLabel, value: <bdi dir="auto">{plainShown(t.name)}</bdi> } : null,
            t.source && (desc > 0 || t.descendants_more)
              ? { key: "inside", label: WAITING_WORDS.insideLabel, value: <span>{WAITING_WORDS.copyInsideCount(desc, t.descendants_more)}</span> }
              : null,
          ]}
        />
        {!t.source ? <p class="held-more-note">{WAITING_WORDS.copySourceUnreadable}</p> : null}
      </div>
    );
  }

  if (item.action === "create") {
    const pairs = (t.fields ?? []) as HeldTouchPair[];
    const isFile = t.type?.startsWith("atom.file") ?? false;
    const ctField = pairs.find(p => p.key === "content_type")?.value;
    const encField = pairs.find(p => p.key === "encoding")?.value;
    const textPair = pairs.find(p => p.key === "text");
    const isBinary =
      rawDoc?.encoding === "base64" ||
      encField === "base64" ||
      isBinaryContentType(typeof rawDoc?.content_type === "string" ? rawDoc.content_type : ctField) ||
      pairs.some(p => BINARY_KEYS.has(p.key)) ||
      (textPair !== undefined && isBinaryText(textPair.value));

    const plainPairs: HeldTouchPair[] = [];
    let hasOtherFields = Boolean(t.has_config || t.urn);
    let tooLong = Boolean(t.fields_more);
    let textPreview: string | null = null;

    for (const p of pairs) {
      const isNull =
        (rawDoc !== null && Object.hasOwn(rawDoc, p.key) && rawDoc[p.key] === null) ||
        (rawDoc === null && isFile && (p.key === "fields" || p.key === "frontmatter_error") && p.value === "null");
      if (isNull) continue;
      if (p.key === "text") {
        if (!isBinary) {
          const lineCount = splitLinesForDiff(p.value).length;
          if (p.value.length > FRONT_TEXT_MAX_CHARS || lineCount > FRONT_TEXT_MAX_LINES) {
            tooLong = true;
            textPreview = boundTextPreview(p.value);
          } else {
            textPreview = p.value;
          }
        }
        continue;
      }
      if (isFile && FILE_META_KEYS.has(p.key)) continue;
      if (isFile && isDefaultCreateFileField(t.type, p.key, p.value)) continue;
      if (
        PLAIN_FRONT_KEYS.has(p.key) &&
        !isBinaryText(p.value) &&
        p.value.length <= FRONT_FIELD_MAX_CHARS &&
        !isObjectValue(rawDoc, p.key)
      ) {
        plainPairs.push(p);
      } else {
        hasOtherFields = true;
      }
    }

    const frontNote = isBinary
      ? WAITING_WORDS.notShownCreateBinary
      : tooLong
        ? WAITING_WORDS.notShownCreateTooLong
        : hasOtherFields
          ? WAITING_WORDS.notShownCreateOtherFields
          : null;

    return (
      <div class="held-touch">
        <KeyValue
          look="compact"
          entries={[
            {
              key: "place",
              label: WAITING_WORDS.placeLabel,
              value: t.path && t.path.length > 0 ? <PathLine steps={t.path} truncated={t.path_more} myDir={myDir} /> : <AtomPill atom={t.parent} fallback={WAITING_WORDS.unreadablePlace} />,
            },
            t.type
              ? {
                  key: "type",
                  label: WAITING_WORDS.typeLabel,
                  value: <bdi dir="auto">{plainShown(kindLabelOf(t.type))}</bdi>,
                }
              : null,
          ]}
        />
        {plainPairs.length > 0 ? (
          <KeyValue
            look="compact"
            entries={plainPairs.map(p => ({
              key: p.key,
              labelContent: <bdi dir="auto">{plainShown(asWords(p.key))}</bdi>,
              value: <bdi dir="auto">{plainShown(p.value)}</bdi>,
            }))}
          />
        ) : null}
        {textPreview !== null ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.textLabel}</p>
            <div class="held-text-block" dir="auto">
              {multilineShown(textPreview)}
            </div>
          </div>
        ) : null}
        {frontNote !== null ? <p class="held-more-note">{frontNote}</p> : null}
      </div>
    );
  }

  if (item.action === "update") {
    const diffs = (t.fields ?? []) as HeldTouchDiff[];
    const isFile = t.atom?.type?.startsWith("atom.file") ?? false;
    const ctDiff = diffs.find(d => d.key === "content_type");
    const encDiff = diffs.find(d => d.key === "encoding");
    const textDiff = diffs.find(d => d.key === "text");
    const isBinary =
      rawDoc?.encoding === "base64" ||
      encDiff?.after === "base64" ||
      encDiff?.before === "base64" ||
      isBinaryContentType(typeof rawDoc?.content_type === "string" ? rawDoc.content_type : ctDiff?.after ?? ctDiff?.before) ||
      diffs.some(d => BINARY_KEYS.has(d.key)) ||
      (textDiff !== undefined &&
        ((textDiff.before !== undefined && isBinaryText(textDiff.before)) ||
          (textDiff.after !== undefined && isBinaryText(textDiff.after))));

    const plainFieldDiffs: HeldTouchDiff[] = [];
    const metaDiffs: HeldTouchDiff[] = [];
    const otherDiffs: HeldTouchDiff[] = [];
    const typeDiff = diffs.find(d => d.key === "type") ?? null;

    for (const d of diffs) {
      if (d.key === "text" || d.key === "type") continue;
      if (isFile && FILE_META_KEYS.has(d.key)) {
        metaDiffs.push(d);
        continue;
      }
      const valTooLong =
        (d.before !== undefined && d.before.length > FRONT_FIELD_MAX_CHARS) ||
        (d.after !== undefined && d.after.length > FRONT_FIELD_MAX_CHARS);
      const valBinary =
        (d.before !== undefined && isBinaryText(d.before)) ||
        (d.after !== undefined && isBinaryText(d.after));
      if (PLAIN_FRONT_KEYS.has(d.key) && !valTooLong && !valBinary && !isObjectValue(rawDoc, d.key)) {
        plainFieldDiffs.push(d);
      } else {
        otherDiffs.push(d);
      }
    }

    const renderedText = textDiff && !isBinary ? TextDiffBlock({ before: textDiff.before, after: textDiff.after }) : null;
    const hasFrontContent = renderedText !== null || plainFieldDiffs.length > 0 || typeDiff !== null;
    const flagTooLong = Boolean(renderedText?.tooLong || t.fields_more);
    const frontNote = isBinary
      ? hasFrontContent
        ? WAITING_WORDS.notShownMoreBinary
        : WAITING_WORDS.notShownOnlyBinary
      : flagTooLong
        ? WAITING_WORDS.notShownTooLong
        : otherDiffs.length > 0
          ? hasFrontContent
            ? WAITING_WORDS.notShownOtherFields
            : WAITING_WORDS.notShownOnlyOtherFields
          : !hasFrontContent && metaDiffs.length > 0
            ? WAITING_WORDS.notShownOnlyOtherFields
            : null;

    return (
      <div class="held-touch">
        <div class="held-touch-head">
          <AtomPill atom={t.atom} fallback={WAITING_WORDS.unreadableAtom} />
          {t.path && t.path.length > 0 ? (
            <p class="held-path">
              <PathLine steps={t.path} truncated={t.path_more} myDir={myDir} />
            </p>
          ) : null}
        </div>
        {typeDiff !== null ? (
          <KeyValue
            look="compact"
            entries={[
              {
                key: "kind",
                label: WAITING_WORDS.typeLabel,
                valueClass: "held-diff",
                value: (
                  <>
                    {typeDiff.before !== undefined ? (
                      <span class="held-diff-before">
                        <bdi dir="auto">{plainShown(kindLabelOf(typeDiff.before))}</bdi>
                      </span>
                    ) : null}
                    {typeDiff.before !== undefined && typeDiff.after !== undefined ? (
                      <span class="held-diff-arrow" aria-hidden="true">→</span>
                    ) : null}
                    {typeDiff.after !== undefined ? (
                      <span class="held-diff-after">
                        <bdi dir="auto">{plainShown(kindLabelOf(typeDiff.after))}</bdi>
                      </span>
                    ) : null}
                  </>
                ),
              },
            ]}
          />
        ) : null}
        {renderedText !== null ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.changesLabel}</p>
            {renderedText.node}
          </div>
        ) : null}
        {plainFieldDiffs.length > 0 ? (
          <div class="held-subblock">
            {renderedText === null ? <p class="held-label">{WAITING_WORDS.changesLabel}</p> : null}
            <KeyValue
              look="compact"
              entries={plainFieldDiffs.map(d => ({
                key: d.key,
                labelContent: <bdi dir="auto">{plainShown(asWords(d.key))}</bdi>,
                valueClass: "held-diff",
                value: (
                  <>
                    {d.before !== undefined ? (
                      <span class="held-diff-before">
                        <bdi dir="auto">{plainShown(d.before)}</bdi>
                      </span>
                    ) : null}
                    {d.before !== undefined && d.after !== undefined ? <span class="held-diff-arrow" aria-hidden="true">→</span> : null}
                    {d.after !== undefined ? (
                      <span class="held-diff-after">
                        <bdi dir="auto">{plainShown(d.after)}</bdi>
                      </span>
                    ) : null}
                  </>
                ),
              }))}
            />
          </div>
        ) : null}
        {frontNote !== null ? <p class="held-more-note">{frontNote}</p> : null}
      </div>
    );
  }

  if (item.action === "run") {
    const params = t.params ?? [];
    const query = t.query ?? [];
    const reqLine = [t.request_method, [t.request_host, t.request_pathname].filter(Boolean).join("")].filter(Boolean).join(" ");
    return (
      <div class="held-touch">
        <KeyValue
          look="compact"
          entries={[
            reqLine ? { key: "request", label: WAITING_WORDS.requestLabel, value: <bdi dir="ltr">{plainShown(reqLine)}</bdi> } : null,
            t.flow ? { key: "flow", label: WAITING_WORDS.flowLabel, value: <bdi dir="auto">{plainShown(t.flow)}</bdi> } : null,
            t.entry ? { key: "entry", label: WAITING_WORDS.packageLabel, value: <bdi dir="auto">{plainShown(t.entry)}</bdi> } : null,
            t.version ? { key: "version", label: WAITING_WORDS.versionLabel, value: <bdi dir="auto">{plainShown(t.version)}</bdi> } : null,
          ]}
        />
        <PairsBlock label={WAITING_WORDS.queryLabel} pairs={query} more={false} />
        <PairsBlock label={WAITING_WORDS.paramsLabel} pairs={params} more={false} />
        {t.params_text !== undefined ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.paramsLabel}</p>
            <p class="held-muted">
              <bdi dir="auto">{plainShown(t.params_text)}</bdi>
            </p>
          </div>
        ) : null}
        {t.query_more || t.params_more ? <p class="held-more-note">{WAITING_WORDS.notShownParamsMore}</p> : null}
      </div>
    );
  }

  // action === "message"
  const dataPairs = t.data ?? [];
  return (
    <div class="held-touch">
      <KeyValue
        look="compact"
        entries={[
          t.flow ? { key: "flow", label: WAITING_WORDS.flowLabel, value: <bdi dir="auto">{plainShown(t.flow)}</bdi> } : null,
          t.name ? { key: "name", label: WAITING_WORDS.messageLabel, value: <bdi dir="auto">{plainShown(t.name)}</bdi> } : null,
          t.entry ? { key: "entry", label: WAITING_WORDS.packageLabel, value: <bdi dir="auto">{plainShown(t.entry)}</bdi> } : null,
        ]}
      />
      {dataPairs.length > 0 ? (
        <PairsBlock label={WAITING_WORDS.paramsLabel} pairs={dataPairs} more={false} />
      ) : t.data_text ? (
        <div class="held-subblock">
          <p class="held-label">{WAITING_WORDS.paramsLabel}</p>
          <p class="held-muted">
            <bdi dir="auto">{plainShown(t.data_text)}</bdi>
          </p>
        </div>
      ) : null}
      {t.data_more ? <p class="held-more-note">{WAITING_WORDS.notShownParamsMore}</p> : null}
    </div>
  );
}

function HeldMore({
  item,
  moreOpen,
  setMoreOpen,
  rawOpen,
  setRawOpen,
}: {
  item: HeldCallItem;
  moreOpen: boolean;
  setMoreOpen: (v: boolean) => void;
  rawOpen: boolean;
  setRawOpen: (v: boolean) => void;
}) {
  const t = item.touch;
  const rawType = t.atom?.type ?? t.type;
  const entries = [
    rawType ? { key: "raw-type", label: WAITING_WORDS.rawTypeLabel, quiet: true, value: <bdi dir="auto">{plainShown(rawType)}</bdi> } : null,
    t.request ? { key: "door", label: WAITING_WORDS.doorLabel, quiet: true, value: <bdi dir="auto">{plainShown(t.request.door)}</bdi> } : null,
    t.urn ? { key: "urn", label: "URN", quiet: true, value: <bdi dir="auto">{plainShown(t.urn)}</bdi> } : null,
    ...(item.action === "update"
      ? ((t.fields ?? []) as HeldTouchDiff[]).map(d => {
          const stack = Boolean(d.before?.includes("\n") || d.after?.includes("\n") || (d.before?.length ?? 0) > 60 || (d.after?.length ?? 0) > 60);
          return {
            key: `diff:${d.key}`,
            labelContent: <bdi dir="auto">{plainShown(asWords(d.key))}</bdi>,
            quiet: true,
            valueClass: stack ? "held-diff stacked" : "held-diff",
            value: (
              <>
                {d.before !== undefined ? (
                  <span class="held-diff-before held-raw-val">
                    <bdi dir="auto">{multilineShown(d.before)}</bdi>
                  </span>
                ) : null}
                {d.before !== undefined && d.after !== undefined ? (
                  <span class="held-diff-arrow" aria-hidden="true">
                    {stack ? "↓" : "→"}
                  </span>
                ) : null}
                {d.after !== undefined ? (
                  <span class="held-diff-after held-raw-val">
                    <bdi dir="auto">{multilineShown(d.after)}</bdi>
                  </span>
                ) : null}
              </>
            ),
          };
        })
      : item.action === "create"
        ? ((t.fields ?? []) as HeldTouchPair[]).map(p => ({
            key: `pair:${p.key}`,
            labelContent: <bdi dir="auto">{plainShown(asWords(p.key))}</bdi>,
            quiet: true,
            value: (
              <span class="held-raw-val">
                <bdi dir="auto">{multilineShown(p.value)}</bdi>
              </span>
            ),
          }))
        : item.action === "run"
          ? [
              ...(t.request_method || t.request_host || t.request_pathname
                ? [
                    {
                      key: "run-req",
                      label: WAITING_WORDS.requestLabel,
                      quiet: true,
                      value: (
                        <bdi dir="ltr">
                          {plainShown([t.request_method, [t.request_host, t.request_pathname].filter(Boolean).join("")].filter(Boolean).join(" "))}
                        </bdi>
                      ),
                    },
                  ]
                : []),
              ...(t.query ?? []).map(p => ({
                key: `query:${p.key}`,
                labelContent: <bdi dir="auto">{plainShown(asWords(p.key))}</bdi>,
                quiet: true,
                value: (
                  <span class="held-raw-val">
                    <bdi dir="auto">{multilineShown(p.value)}</bdi>
                  </span>
                ),
              })),
              ...(t.params ?? []).map(p => ({
                key: `param:${p.key}`,
                labelContent: <bdi dir="auto">{plainShown(asWords(p.key))}</bdi>,
                quiet: true,
                value: (
                  <span class="held-raw-val">
                    <bdi dir="auto">{multilineShown(p.value)}</bdi>
                  </span>
                ),
              })),
              ...(t.params_text !== undefined
                ? [
                    {
                      key: "param-text",
                      label: WAITING_WORDS.paramsLabel,
                      quiet: true,
                      value: (
                        <span class="held-raw-val">
                          <bdi dir="auto">{multilineShown(t.params_text)}</bdi>
                        </span>
                      ),
                    },
                  ]
                : []),
            ]
          : item.action === "message"
            ? (t.data ?? []).map(p => ({
                key: `data:${p.key}`,
                labelContent: <bdi dir="auto">{plainShown(asWords(p.key))}</bdi>,
                quiet: true,
                value: (
                  <span class="held-raw-val">
                    <bdi dir="auto">{multilineShown(p.value)}</bdi>
                  </span>
                ),
              }))
            : []),
  ];

  return (
    <div class="held-more-part">
      <Button kind="quiet" expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}>
        {moreOpen ? WAITING_WORDS.lessLabel : WAITING_WORDS.moreLabel}
      </Button>
      {moreOpen ? (
        <div class="held-more-body">
          {entries.some(Boolean) ? <KeyValue look="rows" entries={entries} /> : null}
          {t.request !== undefined ? (
            <div class="held-raw-wrap">
              <Button kind="quiet" expanded={rawOpen} onClick={() => setRawOpen(!rawOpen)}>
                {rawOpen ? WAITING_WORDS.hideRequest : WAITING_WORDS.showRequest}
              </Button>
              {rawOpen ? (
                <pre class="held-raw" dir="ltr">
                  {escapeWireJson(JSON.stringify(t.request, null, 2))}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function HeldDetail({ item, split, listRef }: { item: HeldCallItem; split: boolean; listRef: { current: HTMLElement | null } }) {
  const id = item.id;
  const [submitting, setSubmitting] = useState<"allow" | "refuse" | null>(null);
  const [topError, setTopError] = useState<string | null>(null);
  const [endedBanner, setEndedBanner] = useState<string | null>(null);
  const [scrolled, setScrolled] = useState(false);

  // Stop agent confirmation sheet state.
  const [stopOpen, setStopOpen] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);

  // Full unshortened detail fetched lazily when opened from the bounded list.
  const [fullItem, setFullItem] = useState<HeldCallItem | null>(() => (item.touch.request !== undefined ? item : null));
  const [fullState, setFullState] = useState<"ready" | "loading" | "failed">(() => (item.touch.request !== undefined ? "ready" : "loading"));
  const [fetchAttempt, setFetchAttempt] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);

  // A27 proof state for delete: prefetched passkey challenge + password/TOTP fallback.
  const [ways, setWays] = useState<{ ready: boolean; passkey: boolean; password: boolean; totp: boolean }>({
    ready: false,
    passkey: false,
    password: false,
    totp: false,
  });
  const [showPassword, setShowPassword] = useState(false);
  const [passwordNote, setPasswordNote] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [totp, setTotp] = useState("");
  const [proofError, setProofError] = useState<string | null>(null);

  const titleRef = useRef<HTMLHeadingElement>(null);
  const confirmRef = useRef<HTMLFormElement>(null);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const prefetchedRef = useRef<{ options: RequestOptionsJson; fetchedAt: number } | null>(null);
  const prefetchCtrlRef = useRef<AbortController | null>(null);

  const gone = activeAskGone.value || endedBanner !== null;
  const locked = submitting !== null || stopping || gone;
  const wide = sideBar.value;
  const backFromHome = !split && (history.state as { from?: string } | null)?.from === "/" && canGoBackTo("/");

  const clearConfirmSecrets = () => {
    setShowPassword(false);
    setPassword("");
    setTotp("");
    setProofError(null);
  };

  const fetchPasskeyChallenge = async (who: string | undefined, signal?: AbortSignal): Promise<RequestOptionsJson | null> => {
    if (!who || me.value?.id !== who) return null;
    let activeSignal = signal;
    if (activeSignal === undefined) {
      prefetchCtrlRef.current?.abort();
      const ctrl = new AbortController();
      prefetchCtrlRef.current = ctrl;
      activeSignal = ctrl.signal;
    }
    const res = await api<RequestOptionsJson>("/api/v1/me/proof/passkey/options", { method: "POST", body: {}, signal: activeSignal });
    if (activeSignal.aborted || !mountedRef.current || me.value?.id !== who) return null;
    if (!res.ok || res.data === null || (res.data.allowCredentials?.length ?? 0) === 0) {
      prefetchedRef.current = null;
      return null;
    }
    prefetchedRef.current = { options: res.data, fetchedAt: Date.now() };
    return res.data;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prefetchedRef.current = null;
      prefetchCtrlRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    setMoreOpen(false);
    setRawOpen(false);
    setFetchAttempt(0);
  }, [item.id]);

  useEffect(() => {
    if (item.touch.request !== undefined) {
      setFullItem(item);
      setFullState("ready");
      return;
    }
    if (fullItem !== null && fullItem.id === item.id && fullItem.touch.request !== undefined && fetchAttempt === 0) {
      setFullState("ready");
      return;
    }
    setFullItem(prev => (prev?.id === item.id && prev.touch.request !== undefined ? prev : null));
    setFullState("loading");
    const who = me.value?.id;
    let cancelled = false;
    void fetchAskById(item.id, false).then(fetched => {
      if (cancelled || !mountedRef.current || !who || me.value?.id !== who) return;
      if (fetched === null) {
        activeAskGone.value = true;
        return;
      }
      if (fetched === "unreachable" || !isHeldCall(fetched) || fetched.id !== item.id) {
        setFullState("failed");
        return;
      }
      setFullItem(fetched);
      setFullState("ready");
      if (activeAsk.value !== null && waitingId(activeAsk.value) === item.id) {
        activeAsk.value = fetched;
      }
    });
    return () => {
      cancelled = true;
    };
  }, [item.id, item.touch.request !== undefined, fetchAttempt]);

  // Clear password/TOTP/passkey state immediately if the open request ends or disappears live.
  useEffect(() => {
    if (!gone) return;
    prefetchedRef.current = null;
    prefetchCtrlRef.current?.abort();
    clearConfirmSecrets();
  }, [gone]);

  // AG14 ("Confirming it's you"): prefetch user's ways and passkey challenge as soon as a delete request opens
  // so pressing the primary Delete button invokes `navigator.credentials.get()` immediately on one press.
  useEffect(() => {
    prefetchedRef.current = null;
    prefetchCtrlRef.current?.abort();
    const who = me.value?.id;
    if (!who || !item.needs_proof || gone) return;
    const ctrl = new AbortController();
    prefetchCtrlRef.current = ctrl;
    void (async () => {
      const waysRes = await listMyWays();
      if (ctrl.signal.aborted || !mountedRef.current || me.value?.id !== who) return;
      const list = waysRes.ok && waysRes.data ? waysRes.data.ways : [];
      const hasPasskey = list.some(w => w.kind === "passkey") && webAuthnSupported();
      const hasPassword = list.some(w => w.kind === "password");
      const hasTotp = list.some(w => w.kind === "app");
      setWays({ ready: true, passkey: hasPasskey, password: hasPassword, totp: hasTotp });
      if (hasPasskey) {
        await fetchPasskeyChallenge(who, ctrl.signal);
      }
    })();
    return () => ctrl.abort();
  }, [id, item.needs_proof, gone]);

  useEffect(() => {
    if (showPassword) setTimeout(() => confirmRef.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus());
  }, [showPassword]);

  // Keep stack TopBar quiet until the heading scrolls out of view (UX12).
  useEffect(() => {
    if (split) return;
    const el = titleRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver(([entry]) => setScrolled(!entry!.isIntersecting));
    obs.observe(el);
    return () => obs.disconnect();
  }, [split, id]);

  const leaveAfterAction = (nextFocusId: string | null) => {
    if (split) {
      activeAsk.value = null;
      activeAskGone.value = false;
      replacePath("/waiting", true);
      syncDocumentTitle();
      setTimeout(() => {
        if (nextFocusId !== null) {
          const btn = listRef.current?.querySelector<HTMLElement>(`[data-live-id="${CSS.escape(nextFocusId)}"]`);
          if (btn) {
            btn.focus();
            return;
          }
        }
        const emptyTitle = document.querySelector<HTMLElement>(".waiting-view .empty-title");
        if (emptyTitle) {
          emptyTitle.focus({ preventScroll: true });
          return;
        }
        focusViewTitle();
      });
      return;
    }
    const from = (history.state as { from?: string } | null)?.from;
    if ((from === "/" && canGoBackTo("/")) || (from === "/waiting" && canGoBackTo("/waiting"))) {
      history.back();
    } else {
      activeAsk.value = null;
      activeAskGone.value = false;
      replacePath("/waiting", true);
      void show({ place: "waiting", id: null }, {}, true);
    }
  };

  const dismissGone = () => {
    activeAsk.value = null;
    activeAskGone.value = false;
    if (split) {
      replacePath("/waiting", true);
      syncDocumentTitle();
      focusViewTitle();
      return;
    }
    if (canGoBackTo("/waiting")) {
      history.back();
      return;
    }
    replacePath("/waiting", true);
    syncDocumentTitle();
    void show({ place: "waiting", id: null }, {}, true);
  };

  const submitAnswer = async (choice: "allow" | "refuse", proofBody: { proof?: string; current?: string; code?: string } = {}) => {
    const idsBefore = (asksList.value ?? []).map(waitingId);
    const nextFocusId = nextSurvivingId(id, idsBefore, idsBefore.filter(x => x !== id));

    const outcome = await submitHeldCallAnswer(id, choice, proofBody);
    if (outcome === null) return;
    const stillOpen = mountedRef.current && activeAsk.value !== null && waitingId(activeAsk.value) === id;

    if (outcome.kind === "allowed" || outcome.kind === "refused" || outcome.kind === "failed") {
      if (mountedRef.current) {
        setSubmitting(null);
        setShowPassword(false);
        setPassword("");
        setTotp("");
      }
      if (outcome.kind === "refused") {
        announce(WAITING_WORDS.requestRefused);
        if (stillOpen) leaveAfterAction(nextFocusId);
        return;
      }
      if (outcome.kind === "failed") {
        if (stillOpen) setEndedBanner(said(outcome.failure));
        return;
      }
      announce(WAITING_WORDS.requestAllowed);
      if (stillOpen) leaveAfterAction(nextFocusId);
      return;
    }

    if (outcome.kind === "session_ended") {
      remoteSignOut();
      return;
    }
    if (outcome.kind === "needs_proof") {
      if (stillOpen) {
        setSubmitting(null);
        setShowPassword(true);
        setProofError(said(outcome.code));
      }
      return;
    }
    if (outcome.kind === "stale") {
      if (stillOpen) {
        setSubmitting(null);
        clearConfirmSecrets();
        setEndedBanner(said("held_call.stale"));
      }
      return;
    }
    if (outcome.kind === "gone") {
      if (stillOpen) {
        setSubmitting(null);
        clearConfirmSecrets();
        activeAskGone.value = true;
      }
      return;
    }
    if (stillOpen) {
      setSubmitting(null);
      setTopError(said(outcome.code));
    }
  };

  const handlePrimaryClick = async () => {
    if (busyRef.current || locked || fullState !== "ready") return;
    setTopError(null);
    setProofError(null);

    if (!item.needs_proof) {
      busyRef.current = true;
      setSubmitting("allow");
      try {
        await submitAnswer("allow");
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // Delete requires fresh A27 proof: try prefetched passkey challenge immediately on one press!
    const who = me.value?.id;
    if (!who) return;
    const cached = prefetchedRef.current;
    const freshCached = cached !== null && Date.now() - cached.fetchedAt < PASSKEY_FRESH_MS ? cached.options : null;

    if (freshCached !== null) {
      // Consume and invoke `navigator.credentials.get()` synchronously before any `await` so
      // browser user-gesture activation stays intact (one-press confirmation).
      prefetchedRef.current = null;
      busyRef.current = true;
      setSubmitting("allow");
      try {
        const assertion = await getPasskeyResponse(freshCached);
        if (!mountedRef.current || me.value?.id !== who) return;
        if (assertion === null) {
          void fetchPasskeyChallenge(who);
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(WAITING_WORDS.confirmPasskeyFallback);
          }
          setSubmitting(null);
          return;
        }
        const verified = await api<{ proof: string; until: string }>("/api/v1/me/proof/passkey", {
          method: "POST",
          body: assertion,
        });
        if (!mountedRef.current || me.value?.id !== who) return;
        if (!verified.ok || verified.data === null) {
          void fetchPasskeyChallenge(who);
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(said(answerError(verified)));
          }
          setSubmitting(null);
          return;
        }
        await submitAnswer("allow", { proof: verified.data.proof });
      } catch {
        if (!mountedRef.current || me.value?.id !== who) return;
        void fetchPasskeyChallenge(who);
        if (ways.password) {
          setShowPassword(true);
          setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
        } else {
          setTopError(WAITING_WORDS.confirmPasskeyFallback);
        }
        setSubmitting(null);
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // No fresh prefetched passkey challenge: try fetching one if user has passkey + WebAuthn, else password fallback.
    if (ways.passkey && webAuthnSupported()) {
      busyRef.current = true;
      setSubmitting("allow");
      try {
        const options = await fetchPasskeyChallenge(who);
        if (!mountedRef.current || me.value?.id !== who) return;
        if (options !== null) {
          prefetchedRef.current = null;
          const assertion = await getPasskeyResponse(options);
          if (!mountedRef.current || me.value?.id !== who) return;
          if (assertion !== null) {
            const verified = await api<{ proof: string; until: string }>("/api/v1/me/proof/passkey", {
              method: "POST",
              body: assertion,
            });
            if (mountedRef.current && me.value?.id === who && verified.ok && verified.data !== null) {
              await submitAnswer("allow", { proof: verified.data.proof });
              return;
            }
          }
        }
        if (mountedRef.current && me.value?.id === who) {
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(WAITING_WORDS.confirmPasskeyFallback);
          }
          setSubmitting(null);
        }
      } catch {
        if (mountedRef.current && me.value?.id === who) {
          if (ways.password) {
            setShowPassword(true);
            setPasswordNote(WAITING_WORDS.confirmPasskeyFallback);
          } else {
            setTopError(WAITING_WORDS.confirmPasskeyFallback);
          }
          setSubmitting(null);
        }
      } finally {
        busyRef.current = false;
      }
      return;
    }

    // Password fallback (either no passkey enrolled, or WebAuthn not available on this origin).
    if (!ways.ready || ways.password) {
      setPasswordNote(null);
      setShowPassword(true);
      return;
    }
    setTopError(WAITING_WORDS.noConfirmWay);
  };

  const handlePasswordSubmit = async (e: Event) => {
    e.preventDefault();
    if (busyRef.current || locked) return;
    if (!password) {
      setProofError("Enter your password.");
      confirmRef.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      return;
    }
    if (ways.totp && !totp.trim()) {
      setProofError("Enter your authenticator code.");
      return;
    }
    busyRef.current = true;
    setProofError(null);
    setTopError(null);
    setSubmitting("allow");
    try {
      await submitAnswer("allow", {
        current: password,
        ...(ways.totp ? { code: totp.trim() } : {}),
      });
    } finally {
      busyRef.current = false;
    }
  };

  const handleRefuseClick = async () => {
    if (busyRef.current || locked) return;
    busyRef.current = true;
    setTopError(null);
    clearConfirmSecrets();
    setSubmitting("refuse");
    try {
      await submitAnswer("refuse");
    } finally {
      busyRef.current = false;
    }
  };

  const handleStopConfirm = async () => {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    const who = me.value?.id;
    const idsBefore = (asksList.value ?? []).map(waitingId);
    const remainingIds = (asksList.value ?? [])
      .filter(a => !(a.kind === "held_call" && a.agent.id === item.agent.id))
      .map(waitingId);
    const nextFocusId = nextSurvivingId(id, idsBefore, remainingIds);

    const res = await api(`/api/v1/me/agents/${encodeURIComponent(item.agent.id)}/stop`, { method: "POST" });
    if (!who || me.value?.id !== who || !mountedRef.current) return;
    setStopping(false);

    if (res.ok) {
      setStopOpen(false);
      removeAgentCallsLocal(item.agent.id);
      announce(WAITING_WORDS.requestStoppedAgent(plainShown(item.agent.name)));
      leaveAfterAction(nextFocusId);
      return;
    }
    if (res.status === 401) {
      setStopOpen(false);
      remoteSignOut();
      return;
    }
    // AG14: concurrent stop/removal in another tab -> close sheet and show the same calm banner (no error toast).
    if (res.status === 404 || res.status === 410) {
      setStopOpen(false);
      removeAgentCallsLocal(item.agent.id);
      activeAskGone.value = true;
      return;
    }
    setStopError(said(answerError(res)));
  };

  const myDir = me.value?.directory;
  const sentence = heldCallSentence(item, myDir);
  const primaryLabel = heldCallPrimaryLabel(item);
  const Heading = split ? "h2" : "h1";
  const cappedReason = item.reason ? capReason(item.reason) : null;
  const askedRaw = saidWhenFully(item.held_at);
  const askedWhen = askedRaw.startsWith("Today ") || askedRaw.startsWith("Yesterday ") ? `${askedRaw[0]!.toLowerCase()}${askedRaw.slice(1)}` : askedRaw;

  return (
    <>
      {split ? null : (
        <TopBar
          title={scrolled ? <HeldSentence item={item} myDir={myDir} /> : ""}
          heading={false}
          quiet={!scrolled}
          back={{
            label: backFromHome ? "Home" : "Waiting",
            onClick: () => {
              if (backFromHome || canGoBackTo("/waiting")) {
                history.back();
                return;
              }
              up({ place: "waiting", id: null });
            },
          }}
          search={!wide ? openFind : undefined}
        />
      )}
      <DetailPane split={split} id={`waiting:${id}`} label={plainShown(sentence)}>
        <div class="ask-detail held-detail">
          {!split ? <LiveBanner /> : null}
          <div class="ask-header">
            <p class="ask-from held-from">
              <AgentIcon />
              <bdi dir="auto">{plainShown(item.agent.name)}</bdi>
            </p>
            <p class="ask-timing">
              Asked {askedWhen} · Ends {saidUntilFully(item.until)}
            </p>
            <Heading class="ask-title" tabindex={-1} ref={titleRef}>
              <HeldSentence item={item} myDir={myDir} />
            </Heading>
          </div>

          {gone ? (
            <Banner tone="info" action={{ label: "Back to Waiting", onClick: dismissGone }}>
              {endedBanner ?? WAITING_WORDS.requestGone}
            </Banner>
          ) : null}

          {fullState === "loading" ? (
            <Spinner />
          ) : fullState === "failed" ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => setFetchAttempt(n => n + 1) }}>
              {WAITING_WORDS.fullLoadFailed}
            </Banner>
          ) : (
            <>
              <TouchSummary item={fullItem !== null && fullItem.id === item.id ? fullItem : item} />

              <HeldMore
                item={fullItem !== null && fullItem.id === item.id ? fullItem : item}
                moreOpen={moreOpen}
                setMoreOpen={setMoreOpen}
                rawOpen={rawOpen}
                setRawOpen={setRawOpen}
              />
            </>
          )}

          {cappedReason !== null ? (
            <section class="held-reason" aria-label={plainShown(WAITING_WORDS.agentSays(item.agent.name))}>
              <p class="held-reason-label">
                <bdi dir="auto">{plainShown(item.agent.name)}</bdi> says
              </p>
              <p class="held-reason-text" dir="auto">
                {plainShown(cappedReason)}
              </p>
            </section>
          ) : null}

          {topError ? <Banner tone="failure">{topError}</Banner> : null}

          {showPassword && !gone ? (
            <form class="held-confirm" ref={confirmRef} onSubmit={e => void handlePasswordSubmit(e)} noValidate>
              <p class="held-confirm-title">{WAITING_WORDS.confirmTitle}</p>
              <p class="held-muted">{passwordNote ?? WAITING_WORDS.confirmPasswordHint}</p>
              <Field
                id={`held-pw-${id}`}
                label={WAITING_WORDS.confirmPasswordLabel}
                type="password"
                autocomplete="current-password"
                value={password}
                disabled={locked}
                error={!ways.totp ? proofError ?? undefined : undefined}
                onInput={e => {
                  setPassword((e.target as HTMLInputElement).value);
                  setProofError(null);
                }}
              />
              {ways.totp ? (
                <Field
                  id={`held-code-${id}`}
                  label={WAITING_WORDS.confirmCodeLabel}
                  inputMode="numeric"
                  autocomplete="one-time-code"
                  value={totp}
                  disabled={locked}
                  error={proofError ?? undefined}
                  onInput={e => {
                    setTotp((e.target as HTMLInputElement).value);
                    setProofError(null);
                  }}
                />
              ) : null}
              <div class="held-confirm-actions">
                <Button kind="danger" type="submit" busy={submitting === "allow"} disabled={locked && submitting !== "allow"}>
                  {WAITING_WORDS.confirmSubmit}
                </Button>
                <Button kind="plain" disabled={locked} onClick={clearConfirmSecrets}>
                  {WAITING_WORDS.confirmCancel}
                </Button>
              </div>
            </form>
          ) : null}

          {!(showPassword && !gone) ? (
            <div class={`held-footer${wide ? "" : " over-tabs"}`}>
              <div class="ask-actions few">
                <Button
                  kind={item.needs_proof ? "danger" : "primary"}
                  busy={submitting === "allow"}
                  disabled={(locked && submitting !== "allow") || fullState !== "ready"}
                  onClick={() => void handlePrimaryClick()}
                >
                  {primaryLabel}
                </Button>
                <Button
                  kind="plain"
                  busy={submitting === "refuse"}
                  disabled={locked && submitting !== "refuse"}
                  onClick={() => void handleRefuseClick()}
                >
                  {WAITING_WORDS.dontAllow}
                </Button>
              </div>
            </div>
          ) : (
            <div class="held-confirm-refuse">
              <Button
                kind="plain"
                busy={submitting === "refuse"}
                disabled={locked && submitting !== "refuse"}
                onClick={() => void handleRefuseClick()}
              >
                {WAITING_WORDS.dontAllow}
              </Button>
            </div>
          )}

          <div class="held-foot-stop">
            <Button kind="quiet" disabled={locked} onClick={() => { setStopError(null); setStopOpen(true); }}>
              <span>
                Stop <bdi dir="auto">{plainShown(item.agent.name)}</bdi>…
              </span>
            </Button>
          </div>
        </div>
      </DetailPane>

      {stopOpen ? (
        <Sheet
          title={
            <>
              Stop “<bdi dir="auto">{plainShown(item.agent.name)}</bdi>”?
            </>
          }
          label={plainShown(WAITING_WORDS.stopTitle(item.agent.name))}
          cancel={WAITING_WORDS.confirmCancel}
          primary={{
            label: WAITING_WORDS.stopConfirm,
            danger: true,
            busy: stopping,
            onClick: () => void handleStopConfirm(),
          }}
          onClose={() => setStopOpen(false)}
        >
          <p class="held-stop-body">{WAITING_WORDS.stopBody}</p>
          {stopError ? <Banner tone="failure">{stopError}</Banner> : null}
        </Sheet>
      ) : null}
    </>
  );
}
