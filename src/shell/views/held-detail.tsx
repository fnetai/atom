// AG14 ("What people see"): opened agent request detail (`/waiting/<id>`), lazily loaded with Waiting.
// Renders Atom's own words, W3-filtered touched items/diff/params, delete consequence line,
// isolated agent reason ("<Agent> says") after Atom's words, sticky bottom thumb-reach actions,
// one-press passkey-prefetched A27 confirmation for deletes (with password fallback, never naming
// Touch ID or Face ID), and quiet "Stop <Agent>…" confirmation sheet (focus on Cancel).

import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { _nav, canGoBackTo, replacePath, show, syncDocumentTitle } from "../address";
import { api } from "../api";
import { isAnswerGuarded, noteAnswerGiven, resetAnswerGuard, useCardGuard, useGlobalAnswerGuard } from "../answer-guard";
import { activeAsk, activeAskGone, answerError, asksList, isHeldCall, waitingId, waitingKey, type HeldCallItem, type HeldTouchAtom, type HeldTouchDiff, type HeldTouchPair } from "../asks";
import { fetchAskById } from "../asks-more";
import { announce } from "../announce";
import { submitHeldCallAnswer } from "../held-answer";
import { agentShown, escapeAgentWireJson } from "../../shared/agent-shown";
import { FILE_META_KEYS, heldAtomLabel, isDefaultCreateFileField } from "../held-copy";
import { isFolder, kindLabelOf as atomKindLabel } from "../kinds";
import { nextSurvivingId } from "../live";
import { remoteSignOut } from "../session";
import { me } from "../state";
import { Banner, Button, DocumentIcon, FolderIcon, Waiting as Spinner } from "../ui/components";
import { Field } from "../ui/field";
import { KeyValue } from "../ui/key-value";
import { sideBar } from "../ui/layout";
import { analyzeTextDiff, TextDiff } from "../ui/text-diff";
import { listMyWays } from "../vault-data";
import { heldCallPrimaryLabel, heldDeleteConsequence, WAITING_WORDS } from "../waiting-words";
import { getPasskeyResponse, webAuthnSupported, type RequestOptionsJson } from "../webauthn";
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
const BINARY_KEYS = new Set(["bytes", "data_b64", "archive"]);
const BINARY_CTRL_RE = /[\u0000-\u0008\u000e-\u001f]/;
const LOOKS_LITERAL_RE = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

function markInvisibles(s: string): string {
  return agentShown(s);
}

/** Preserves real line breaks while sanitizing control, BiDi, and invisible characters on each line. */
function multilineShown(s: string): string {
  return agentShown(s, { keepNewlines: true });
}

function splitLinesForCount(s: string): string[] {
  const lines = s.split(/\r\n|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function boundTextPreview(s: string): string {
  const lines = splitLinesForCount(s).slice(0, FRONT_PREVIEW_LINES);
  const joined = lines.join("\n");
  if (joined.length > FRONT_PREVIEW_CHARS) return `${joined.slice(0, FRONT_PREVIEW_CHARS)}…`;
  return splitLinesForCount(s).length > FRONT_PREVIEW_LINES || s.length > FRONT_PREVIEW_CHARS ? `${joined}…` : joined;
}

function isBinaryText(s: string): boolean {
  return BINARY_CTRL_RE.test(s);
}

function formatExactScalar(pair: HeldTouchPair, rawObj: Record<string, unknown> | null): string {
  if (rawObj !== null && Object.hasOwn(rawObj, pair.key)) {
    const raw = rawObj[pair.key];
    if (raw === "") return '""';
    if (typeof raw === "string") {
      if (LOOKS_LITERAL_RE.test(raw) || raw.startsWith("{") || raw.startsWith("[")) return JSON.stringify(agentShown(raw));
      return agentShown(raw);
    }
    if (raw === null || typeof raw === "number" || typeof raw === "boolean") return String(raw);
    try {
      return agentShown(JSON.stringify(raw));
    } catch {
      return agentShown(pair.value);
    }
  }
  if (pair.value === "") return '""';
  return agentShown(pair.value);
}

function rawArgObject(item: HeldCallItem, field: "query" | "params" | "data"): Record<string, unknown> | null {
  const args = item.touch.request?.args;
  if (!args || typeof args[field] !== "object" || args[field] === null || Array.isArray(args[field])) return null;
  return args[field] as Record<string, unknown>;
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

function DiffArrow({ stacked }: { stacked?: boolean }) {
  return (
    <>
      <span class="visually-hidden"> to </span>
      <span class="held-diff-arrow" aria-hidden="true">{stacked ? "↓" : "→"}</span>
    </>
  );
}

function formatTypedDiffValue(val: string, kind: string | undefined, raw: boolean): string {
  const fmt = raw ? multilineShown : markInvisibles;
  if (kind !== undefined) return fmt(val);
  if (val === "") return '""';
  if (LOOKS_LITERAL_RE.test(val) || val.startsWith("{") || val.startsWith("[")) return JSON.stringify(fmt(val));
  return fmt(val);
}

function DiffPairValue({
  before,
  after,
  beforeType,
  afterType,
  typed,
  raw,
}: {
  before?: string;
  after?: string;
  beforeType?: string;
  afterType?: string;
  typed?: boolean;
  raw?: boolean;
}) {
  const fmt = raw ? multilineShown : markInvisibles;
  const renderVal = (val: string, kind: string | undefined) => (typed ? formatTypedDiffValue(val, kind, Boolean(raw)) : fmt(val));
  return (
    <>
      {before !== undefined ? (
        <span class={raw ? "held-diff-before held-raw-val" : "held-diff-before"}>
          <span class="visually-hidden">Removed: </span>
          <bdi dir="auto">{renderVal(before, beforeType)}</bdi>
        </span>
      ) : null}
      {before !== undefined && after !== undefined ? <DiffArrow stacked={raw && Boolean(before.includes("\n") || after.includes("\n") || before.length > 60 || after.length > 60)} /> : null}
      {after !== undefined ? (
        <span class={raw ? "held-diff-after held-raw-val" : "held-diff-after"}>
          <span class="visually-hidden">Added: </span>
          <bdi dir="auto">{renderVal(after, afterType)}</bdi>
        </span>
      ) : null}
    </>
  );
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
            <bdi dir="auto">{agentShown(heldAtomLabel(step, myDir))}</bdi>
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
      <bdi dir="auto">{agentShown(label)}</bdi>
    </span>
  );
}

function heldOutcomeSentence(item: HeldCallItem, allowed: boolean, myDir?: string | null): string {
  const prefix = allowed ? "You allowed" : "You didn’t allow";
  const t = item.touch;
  const label = (atom?: HeldTouchAtom) => (atom ? `“${agentShown(heldAtomLabel(atom, myDir))}”` : null);
  const nouns: Record<string, [string, string | null]> = {
    update: ["the update", label(t.atom)],
    delete: ["the delete", label(t.atom)],
    move: ["the move", label(t.atom)],
    create: t.copy ? ["the copy", label(t.source)] : ["creating", t.name ? `“${agentShown(t.name)}”` : null],
    run: ["running", t.flow ? `“${agentShown(t.flow)}”` : null],
    message: ["sending", t.name ? `“${agentShown(t.name)}”` : null],
  };
  const [act, what] = nouns[item.action] ?? ["the request", null];
  const join = act.startsWith("the ") ? " of " : " ";
  return what ? `${prefix} ${act}${join}${what}.` : `${prefix} ${act}.`;
}

function HeldReason({ name, reason }: { name: string; reason: string }) {
  return (
    <section class="held-reason" aria-label={agentShown(WAITING_WORDS.agentSays(name))}>
      <p class="held-reason-label">
        <bdi dir="auto">{agentShown(name)}</bdi> says
      </p>
      <p class="held-reason-text" dir="auto">
        {agentShown(reason)}
      </p>
    </section>
  );
}

function kindLabelOf(typeName: string): string {
  const friendly = atomKindLabel({ id: "", name: "", type: typeName });
  if (friendly !== "Document" || typeName === "atom") return friendly;
  return asWords(typeName);
}

function ExactPairsBlock({
  label,
  pairs,
  rawObj,
}: {
  label: string;
  pairs: HeldTouchPair[];
  rawObj: Record<string, unknown> | null;
}) {
  if (pairs.length === 0) return null;
  return (
    <div class="held-subblock">
      <p class="held-label">{label}</p>
      <KeyValue
        look="compact"
        entries={pairs.map(p => ({
          key: p.key,
          labelContent: <bdi dir="auto">{agentShown(p.key)}</bdi>,
          value: <bdi dir="auto">{formatExactScalar(p, rawObj)}</bdi>,
        }))}
      />
    </div>
  );
}

function FrontNotes({ notes }: { notes: readonly string[] }) {
  if (notes.length === 0) return null;
  return (
    <>
      {notes.map((n, i) => (
        <p class="held-more-note" key={i}>{n}</p>
      ))}
    </>
  );
}

const DIFF_WORDS = {
  onlyInvisibleChange: WAITING_WORDS.onlyInvisibleChange,
  onlyEndLineEndChange: WAITING_WORDS.onlyEndLineEndChange,
  lineEndsAlsoChange: WAITING_WORDS.lineEndsAlsoChange,
  endLineEndAlsoChanges: WAITING_WORDS.endLineEndAlsoChanges,
};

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
            <p class="held-label" id={`held-inside-${item.id}`}>{WAITING_WORDS.insideLabel}</p>
            <ul class="held-touch-list" aria-labelledby={`held-inside-${item.id}`}>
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
        {t.descendants_hidden ? <p class="held-more-note">{WAITING_WORDS.moveHiddenInsideNote}</p> : null}
        {t.descendants_uncounted ? <p class="held-more-note">{WAITING_WORDS.moveUncountedNote}</p> : null}
      </div>
    );
  }

  if (item.action === "create" && t.copy) {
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
            t.name ? { key: "name", label: WAITING_WORDS.newNameLabel, value: <bdi dir="auto">{agentShown(t.name)}</bdi> } : null,
          ]}
        />
        {!t.source ? <p class="held-more-note">{WAITING_WORDS.copySourceUnreadable}</p> : null}
        {t.args_unreadable ? <p class="held-more-note">{WAITING_WORDS.unreadableArgsNote}</p> : null}
      </div>
    );
  }

  if (item.action === "create") {
    const pairs = (t.fields ?? []) as HeldTouchPair[];
    const isFile = t.type?.startsWith("atom.file") ?? false;
    const encField = pairs.find(p => p.key === "encoding")?.value;
    const textPair = pairs.find(p => p.key === "text");
    const isBinary =
      textPair !== undefined
        ? isBinaryText(textPair.value)
        : rawDoc?.encoding === "base64" || encField === "base64";

    const plainPairs: HeldTouchPair[] = [];
    let hasOtherFields = Boolean(t.has_config || t.urn);
    let tooLong = Boolean(t.fields_more);
    let textPreview: string | null = null;
    let scalarCount = 0;

    for (const p of pairs) {
      const isJsonOrYaml = t.type === "atom.file.json" || t.type === "atom.file.yaml";
      const isServerNull =
        isFile &&
        (p.key === "fields" || p.key === "frontmatter_error" || (isJsonOrYaml && p.key === "parse_error")) &&
        p.value === "null" &&
        (rawDoc === null || !Object.hasOwn(rawDoc, p.key) || rawDoc[p.key] === null);
      if (isServerNull) continue;
      if (p.key === "text") {
        if (!isBinary) {
          const lineCount = splitLinesForCount(p.value).length;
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
      const isScalarFront =
        !BINARY_KEYS.has(p.key) &&
        !isBinaryText(p.value) &&
        p.value.length <= FRONT_FIELD_MAX_CHARS &&
        !isObjectValue(rawDoc, p.key);
      if (isScalarFront && scalarCount < 6) {
        plainPairs.push(p);
        scalarCount++;
      } else {
        hasOtherFields = true;
      }
    }

    const frontNotes: string[] = [];
    if (isBinary) frontNotes.push(WAITING_WORDS.notShownCreateBinary);
    if (tooLong) frontNotes.push(WAITING_WORDS.notShownCreateTooLong);
    if (hasOtherFields) frontNotes.push(WAITING_WORDS.notShownCreateOtherFields);
    if (t.args_unreadable) frontNotes.push(WAITING_WORDS.unreadableArgsNote);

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
                  value: <bdi dir="auto">{agentShown(kindLabelOf(t.type))}</bdi>,
                }
              : null,
          ]}
        />
        {plainPairs.length > 0 ? (
          <KeyValue
            look="compact"
            entries={plainPairs.map(p => ({
              key: p.key,
              labelContent: <bdi dir="auto">{agentShown(asWords(p.key))}</bdi>,
              value: <bdi dir="auto">{formatExactScalar(p, rawDoc)}</bdi>,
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
        <FrontNotes notes={frontNotes} />
      </div>
    );
  }

  if (item.action === "update") {
    const diffs = (t.fields ?? []) as HeldTouchDiff[];
    const isFile = t.atom?.type?.startsWith("atom.file") ?? false;
    const textDiff = diffs.find(d => d.key === "text");
    const isBinary =
      textDiff !== undefined &&
      ((textDiff.before !== undefined && isBinaryText(textDiff.before)) ||
        (textDiff.after !== undefined && isBinaryText(textDiff.after)));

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
      if (
        typeDiff !== null &&
        d.key === "content_type" &&
        typeDiff.after !== undefined &&
        d.after !== undefined &&
        isDefaultCreateFileField(typeDiff.after, "content_type", d.after)
      ) {
        metaDiffs.push(d);
        continue;
      }
      const valTooLong =
        (d.before !== undefined && d.before.length > FRONT_FIELD_MAX_CHARS) ||
        (d.after !== undefined && d.after.length > FRONT_FIELD_MAX_CHARS);
      const valBinary =
        (d.before !== undefined && isBinaryText(d.before)) ||
        (d.after !== undefined && isBinaryText(d.after));
      const isScalarFront = !BINARY_KEYS.has(d.key) && !valTooLong && !valBinary && !isObjectValue(rawDoc, d.key);
      if (isScalarFront && plainFieldDiffs.length < 6) {
        plainFieldDiffs.push(d);
      } else {
        otherDiffs.push(d);
      }
    }

    const diffSummary =
      textDiff && !isBinary && textDiff.before !== undefined && textDiff.after !== undefined
        ? analyzeTextDiff(textDiff.before, textDiff.after, DIFF_WORDS)
        : null;
    const hasTextFront = textDiff !== undefined && !isBinary;

    const hasFrontContent = hasTextFront || plainFieldDiffs.length > 0 || typeDiff !== null;
    const flagTooLong = Boolean(
      (diffSummary !== null && diffSummary.tooLong) ||
        (textDiff !== undefined && !isBinary && diffSummary === null && ((textDiff.before?.length ?? 0) > FRONT_TEXT_MAX_CHARS || (textDiff.after?.length ?? 0) > FRONT_TEXT_MAX_CHARS)) ||
        t.fields_more,
    );
    const frontNotes: string[] = [];
    if (diffs.length === 0 && !t.fields_more && !t.args_unreadable) {
      frontNotes.push(WAITING_WORDS.nothingWouldChange);
    } else {
      if (isBinary) frontNotes.push(hasFrontContent ? WAITING_WORDS.notShownMoreBinary : WAITING_WORDS.notShownOnlyBinary);
      if (flagTooLong) frontNotes.push(WAITING_WORDS.notShownTooLong);
      if (otherDiffs.length > 0) {
        frontNotes.push(hasFrontContent ? WAITING_WORDS.notShownOtherFields : WAITING_WORDS.notShownOnlyOtherFields);
      } else if (!hasFrontContent && metaDiffs.length > 0) {
        frontNotes.push(WAITING_WORDS.notShownOnlyOtherFields);
      }
    }
    if (t.args_unreadable) frontNotes.push(WAITING_WORDS.unreadableArgsNote);
    if (!hasFrontContent && frontNotes.length === 0) frontNotes.push(WAITING_WORDS.defaultFallbackNote);

    const sameKindLabel =
      typeDiff !== null &&
      typeDiff.before !== undefined &&
      typeDiff.after !== undefined &&
      kindLabelOf(typeDiff.before) === kindLabelOf(typeDiff.after);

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
                  <DiffPairValue
                    before={typeDiff.before !== undefined ? (sameKindLabel ? typeDiff.before : kindLabelOf(typeDiff.before)) : undefined}
                    after={typeDiff.after !== undefined ? (sameKindLabel ? typeDiff.after : kindLabelOf(typeDiff.after)) : undefined}
                  />
                ),
              },
            ]}
          />
        ) : null}
        {hasTextFront ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.changesLabel}</p>
            <TextDiff before={textDiff!.before} after={textDiff!.after} words={DIFF_WORDS} />
          </div>
        ) : null}
        {plainFieldDiffs.length > 0 ? (
          <div class="held-subblock">
            {!hasTextFront ? <p class="held-label">{WAITING_WORDS.changesLabel}</p> : null}
            <KeyValue
              look="compact"
              entries={plainFieldDiffs.map(d => ({
                key: d.key,
                labelContent: <bdi dir="auto">{agentShown(asWords(d.key))}</bdi>,
                valueClass: "held-diff",
                value: (
                  <DiffPairValue
                    before={d.before}
                    after={d.after}
                    beforeType={d.before_type}
                    afterType={d.after_type}
                    typed
                  />
                ),
              }))}
            />
          </div>
        ) : null}
        <FrontNotes notes={frontNotes} />
      </div>
    );
  }

  if (item.action === "run") {
    const params = t.params ?? [];
    const query = t.query ?? [];
    const reqLine = [t.request_method, [t.request_host, t.request_pathname].filter(Boolean).join("")].filter(Boolean).join(" ");
    const frontNotes: string[] = [];
    if (t.query_more || t.params_more) frontNotes.push(WAITING_WORDS.notShownParamsMore);
    if (t.args_unreadable) frontNotes.push(WAITING_WORDS.unreadableArgsNote);
    return (
      <div class="held-touch">
        <KeyValue
          look="compact"
          entries={[
            t.flow ? { key: "flow", label: WAITING_WORDS.flowLabel, value: <bdi dir="auto">{agentShown(t.flow)}</bdi> } : null,
            { key: "entry", label: WAITING_WORDS.packageLabel, value: t.entry ? <bdi dir="auto">{agentShown(t.entry)}</bdi> : <span class="held-muted">{WAITING_WORDS.unreadablePackage}</span> },
            t.version ? { key: "version", label: WAITING_WORDS.versionLabel, value: <bdi dir="auto">{agentShown(t.version)}</bdi> } : null,
          ]}
        />
        <ExactPairsBlock label={WAITING_WORDS.queryLabel} pairs={query} rawObj={rawArgObject(item, "query")} />
        <ExactPairsBlock label={WAITING_WORDS.paramsLabel} pairs={params} rawObj={rawArgObject(item, "params")} />
        {t.params_text !== undefined ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.paramsLabel}</p>
            <p class="held-muted">
              <bdi dir="auto">{t.params_text === "" ? '""' : agentShown(t.params_text)}</bdi>
            </p>
          </div>
        ) : null}
        {reqLine ? (
          <KeyValue
            look="compact"
            entries={[{ key: "request", label: WAITING_WORDS.requestLabel, value: <bdi dir="ltr">{agentShown(reqLine)}</bdi> }]}
          />
        ) : null}
        <FrontNotes notes={frontNotes} />
      </div>
    );
  }

  if (item.action === "message") {
    const dataPairs = t.data ?? [];
    const frontNotes: string[] = [];
    if (t.data_more) frontNotes.push(WAITING_WORDS.notShownParamsMore);
    if (t.args_unreadable) frontNotes.push(WAITING_WORDS.unreadableArgsNote);
    return (
      <div class="held-touch">
        <KeyValue
          look="compact"
          entries={[
            t.run_id ? { key: "run", label: WAITING_WORDS.runLabel, value: <bdi dir="ltr">{agentShown(t.run_id)}</bdi> } : null,
            t.flow ? { key: "flow", label: WAITING_WORDS.flowLabel, value: <bdi dir="auto">{agentShown(t.flow)}</bdi> } : null,
            t.name ? { key: "name", label: WAITING_WORDS.messageLabel, value: <bdi dir="auto">{agentShown(t.name)}</bdi> } : null,
            { key: "entry", label: WAITING_WORDS.packageLabel, value: t.entry ? <bdi dir="auto">{agentShown(t.entry)}</bdi> : <span class="held-muted">{WAITING_WORDS.unreadablePackage}</span> },
            t.version ? { key: "version", label: WAITING_WORDS.versionLabel, value: <bdi dir="auto">{agentShown(t.version)}</bdi> } : null,
          ]}
        />
        {dataPairs.length > 0 ? (
          <ExactPairsBlock label={WAITING_WORDS.paramsLabel} pairs={dataPairs} rawObj={rawArgObject(item, "data")} />
        ) : t.data_text !== undefined ? (
          <div class="held-subblock">
            <p class="held-label">{WAITING_WORDS.paramsLabel}</p>
            <p class="held-muted">
              <bdi dir="auto">{t.data_text === "" ? '""' : agentShown(t.data_text)}</bdi>
            </p>
          </div>
        ) : null}
        <FrontNotes notes={frontNotes} />
      </div>
    );
  }

  return (
    <div class="held-touch">
      <p class="held-more-note">{WAITING_WORDS.defaultFallbackNote}</p>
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
  const rawDoc = rawDocOf(item);
  const rawQuery = rawArgObject(item, "query");
  const rawParams = rawArgObject(item, "params");
  const rawData = rawArgObject(item, "data");
  const isFile = rawType?.startsWith("atom.file") ?? false;

  const sortFields = <T extends { key: string }>(items: readonly T[]): T[] => {
    if (!isFile) return [...items];
    return [
      ...items.filter(i => !FILE_META_KEYS.has(i.key)),
      ...items.filter(i => FILE_META_KEYS.has(i.key)),
    ];
  };

  const entries = [
    rawType ? { key: "raw-type", label: WAITING_WORDS.rawTypeLabel, quiet: true, value: <bdi dir="auto">{agentShown(rawType)}</bdi> } : null,
    t.request ? { key: "door", label: WAITING_WORDS.doorLabel, quiet: true, value: <bdi dir="auto">{agentShown(t.request.door)}</bdi> } : null,
    t.urn ? { key: "urn", label: "URN", quiet: true, value: <bdi dir="auto">{agentShown(t.urn)}</bdi> } : null,
    ...(item.action === "update"
      ? sortFields((t.fields ?? []) as HeldTouchDiff[]).map(d => {
          const stack = Boolean(d.before?.includes("\n") || d.after?.includes("\n") || (d.before?.length ?? 0) > 60 || (d.after?.length ?? 0) > 60);
          return {
            key: `diff:${d.key}`,
            labelContent: <bdi dir="auto">{agentShown(asWords(d.key))}</bdi>,
            quiet: true,
            valueClass: stack ? "held-diff stacked" : "held-diff",
            value: (
              <DiffPairValue
                before={d.before}
                after={d.after}
                beforeType={d.before_type}
                afterType={d.after_type}
                typed={!(isFile && d.key === "text")}
                raw
              />
            ),
          };
        })
      : item.action === "create"
        ? sortFields((t.fields ?? []) as HeldTouchPair[]).map(p => ({
            key: `pair:${p.key}`,
            labelContent: <bdi dir="auto">{agentShown(asWords(p.key))}</bdi>,
            quiet: true,
            value: (
              <span class="held-raw-val">
                <bdi dir="auto">{isFile && p.key === "text" ? multilineShown(p.value) : formatExactScalar(p, rawDoc)}</bdi>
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
                          {agentShown([t.request_method, [t.request_host, t.request_pathname].filter(Boolean).join("")].filter(Boolean).join(" "))}
                        </bdi>
                      ),
                    },
                  ]
                : []),
            ]
          : []),
  ];

  const queryEntries =
    item.action === "run"
      ? (t.query ?? []).map(p => ({
          key: `query:${p.key}`,
          labelContent: <bdi dir="auto">{agentShown(p.key)}</bdi>,
          quiet: true,
          value: (
            <span class="held-raw-val">
              <bdi dir="auto">{formatExactScalar(p, rawQuery)}</bdi>
            </span>
          ),
        }))
      : [];

  const sentEntries =
    item.action === "run"
      ? [
          ...(t.params ?? []).map(p => ({
            key: `param:${p.key}`,
            labelContent: <bdi dir="auto">{agentShown(p.key)}</bdi>,
            quiet: true,
            value: (
              <span class="held-raw-val">
                <bdi dir="auto">{formatExactScalar(p, rawParams)}</bdi>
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
                      <bdi dir="auto">{t.params_text === "" ? '""' : multilineShown(t.params_text)}</bdi>
                    </span>
                  ),
                },
              ]
            : []),
        ]
      : item.action === "message"
        ? [
            ...(t.data ?? []).map(p => ({
              key: `data:${p.key}`,
              labelContent: <bdi dir="auto">{agentShown(p.key)}</bdi>,
              quiet: true,
              value: (
                <span class="held-raw-val">
                  <bdi dir="auto">{formatExactScalar(p, rawData)}</bdi>
                </span>
              ),
            })),
            ...(t.data_text !== undefined
              ? [
                  {
                    key: "data-text",
                    label: WAITING_WORDS.paramsLabel,
                    quiet: true,
                    value: (
                      <span class="held-raw-val">
                        <bdi dir="auto">{t.data_text === "" ? '""' : multilineShown(t.data_text)}</bdi>
                      </span>
                    ),
                  },
                ]
              : []),
          ]
        : [];

  return (
    <div class="held-more-part">
      <Button kind="quiet" expanded={moreOpen} onClick={() => setMoreOpen(!moreOpen)}>
        {moreOpen ? WAITING_WORDS.lessLabel : WAITING_WORDS.moreLabel}
      </Button>
      {moreOpen ? (
        <div class="held-more-body">
          {entries.some(Boolean) ? <KeyValue look="rows" entries={entries} /> : null}
          {queryEntries.length > 0 ? (
            <div class="held-subblock">
              <p class="held-label">{WAITING_WORDS.queryLabel}</p>
              <KeyValue look="rows" entries={queryEntries} />
            </div>
          ) : null}
          {sentEntries.length > 0 ? (
            <div class="held-subblock">
              <p class="held-label">{WAITING_WORDS.paramsLabel}</p>
              <KeyValue look="rows" entries={sentEntries} />
            </div>
          ) : null}
          {t.request !== undefined ? (
            <div class="held-raw-wrap">
              <Button kind="quiet" expanded={rawOpen} onClick={() => setRawOpen(!rawOpen)}>
                {rawOpen ? WAITING_WORDS.hideRequest : WAITING_WORDS.showRequest}
              </Button>
              {rawOpen ? (
                <pre class="held-raw" dir="ltr">
                  {escapeAgentWireJson(JSON.stringify(t.request, null, 2))}
                </pre>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export interface OutcomeNotice {
  title: string;
  detail?: string;
  nextKey: string | null;
}

export function HeldDetail({
  item,
  split,
  listRef,
  hasOtherWaiting = false,
  onNextRequest,
  onOutcome,
}: {
  item: HeldCallItem;
  split: boolean;
  listRef: { current: HTMLElement | null };
  hasOtherWaiting?: boolean;
  onNextRequest?: () => void;
  onOutcome?: (outcome: OutcomeNotice) => void;
}) {
  const id = item.id;
  const [submitting, setSubmitting] = useState<"allow" | "refuse" | null>(null);
  const [topError, setTopError] = useState<string | null>(null);
  const [endedBanner, setEndedBanner] = useState<string | null>(null);

  // Full unshortened detail fetched lazily when opened from the bounded list.
  const [fullItem, setFullItem] = useState<HeldCallItem | null>(() => (item.touch.request !== undefined ? item : null));
  const [fullState, setFullState] = useState<"ready" | "loading" | "failed">(() => (item.touch.request !== undefined ? "ready" : "loading"));
  const [fetchAttempt, setFetchAttempt] = useState(0);
  const [moreOpen, setMoreOpen] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const globalGuarded = useGlobalAnswerGuard();
  const { cardGuarded, mountGuarded, isCardGuarded, isMountGuarded } = useCardGuard(id, fullState === "ready");
  const primaryGuarded = globalGuarded || cardGuarded;
  const refuseGuarded = globalGuarded || mountGuarded || (fullState === "ready" && cardGuarded);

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

  const confirmRef = useRef<HTMLFormElement>(null);
  const footerRef = useRef<HTMLDivElement>(null);
  const goneBannerRef = useRef<HTMLDivElement>(null);
  const [unpinned, setUnpinned] = useState(false);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const prefetchedRef = useRef<{ options: RequestOptionsJson; fetchedAt: number } | null>(null);
  const prefetchCtrlRef = useRef<AbortController | null>(null);

  const gone = activeAskGone.value || endedBanner !== null;
  const locked = submitting !== null || gone;
  const wide = sideBar.value;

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
    if (item.touch.request !== undefined) {
      setFullItem(item);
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
    });
    return () => {
      cancelled = true;
    };
  }, [item, fetchAttempt]);

  // Clear password/TOTP/passkey state immediately if the open request ends or disappears live,
  // and keep keyboard focus on the gone banner instead of ringing another row in the list.
  useEffect(() => {
    if (!gone) return;
    prefetchedRef.current = null;
    prefetchCtrlRef.current?.abort();
    clearConfirmSecrets();
    const cur = document.activeElement;
    if (
      cur === null ||
      cur === document.body ||
      cur === document.documentElement ||
      cur.classList.contains("top-bar-title") ||
      listRef.current?.contains(cur)
    ) {
      goneBannerRef.current?.focus({ preventScroll: true });
    }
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

  useLayoutEffect(() => {
    const tabBarEl = document.querySelector<HTMLElement>(".tab-bar");
    const check = () => {
      const footerEl = footerRef.current;
      if (!footerEl) return;
      const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const pane = footerEl.closest<HTMLElement>(".ld-detail-pane");
      const scrollHost = pane ?? footerEl.closest<HTMLElement>(".pane");
      const cardEl = footerEl.closest(".held-detail")?.querySelector<HTMLElement>(".held-touch") ?? null;
      const topBarH = document.querySelector<HTMLElement>(".waiting-view .top-bar")?.offsetHeight ?? 0;
      const tabBarH = tabBarEl?.getBoundingClientRect().height ?? 0;
      if (!pane && tabBarH > 0) footerEl.style.setProperty("--held-over-tabs", `${tabBarH}px`);
      else footerEl.style.removeProperty("--held-over-tabs");
      const availHeight = pane ? pane.clientHeight : Math.max(0, window.innerHeight - topBarH - tabBarH);
      let cardRoom = availHeight;
      if (cardEl !== null) {
        const footerH = footerEl.offsetHeight;
        if (pane) {
          const cardTopAtZero = cardEl.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
          cardRoom = pane.clientHeight - footerH - cardTopAtZero;
        } else {
          const scrollY = scrollHost ? scrollHost.scrollTop : window.scrollY;
          const cardTopAtZero = cardEl.getBoundingClientRect().top + scrollY;
          cardRoom = window.innerHeight - tabBarH - footerH - cardTopAtZero;
        }
      }
      setUnpinned(availHeight < rootFontSize * 28 || footerEl.offsetHeight > availHeight * 0.35 || (cardEl !== null && cardRoom < rootFontSize * 6));
    };
    check();
    window.addEventListener("resize", check);
    const pane = footerRef.current?.closest<HTMLElement>(".ld-detail-pane");
    const cardEl = footerRef.current?.closest(".held-detail")?.querySelector<HTMLElement>(".held-touch") ?? null;
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(check) : null;
    if (ro && pane) ro.observe(pane);
    if (ro && cardEl) ro.observe(cardEl);
    if (ro && footerRef.current) ro.observe(footerRef.current);
    if (ro && tabBarEl) ro.observe(tabBarEl);
    return () => {
      window.removeEventListener("resize", check);
      ro?.disconnect();
    };
  }, [gone, showPassword, fullState, wide]);

  const leaveAfterAction = (nextKey: string | null, outcomeText: string) => {
    if (split) {
      activeAsk.value = null;
      activeAskGone.value = false;
      onOutcome?.({ title: outcomeText, nextKey });
      replacePath("/waiting", true);
      syncDocumentTitle();
      return;
    }
    const from = (history.state as { from?: string } | null)?.from;
    if ((from === "/" && canGoBackTo("/")) || (from === "/waiting" && canGoBackTo("/waiting"))) {
      _nav.setPendingLiveNotice(outcomeText);
      history.back();
    } else {
      activeAsk.value = null;
      activeAskGone.value = false;
      _nav.setPendingLiveNotice(outcomeText);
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
    const myKey = waitingKey(item);
    const keysBefore = (asksList.value ?? []).map(waitingKey);
    const nextKey = nextSurvivingId(myKey, keysBefore, keysBefore.filter(x => x !== myKey));

    const outcome = await submitHeldCallAnswer(id, choice, proofBody);
    if (outcome === null) return;
    const stillOpen = mountedRef.current && (activeAsk.value === null || waitingId(activeAsk.value) === id);

    if (outcome.kind === "allowed" || outcome.kind === "refused" || outcome.kind === "failed") {
      if (mountedRef.current) {
        setSubmitting(null);
        setShowPassword(false);
        setPassword("");
        setTotp("");
      }
      if (outcome.kind === "refused") {
        noteAnswerGiven();
        const sentence = heldOutcomeSentence(fullItem ?? item, false, me.value?.directory);
        announce(sentence);
        if (stillOpen) leaveAfterAction(nextKey, sentence);
        return;
      }
      if (outcome.kind === "failed") {
        noteAnswerGiven();
        if (stillOpen) setEndedBanner(said(outcome.failure));
        return;
      }
      noteAnswerGiven();
      const sentence = heldOutcomeSentence(fullItem ?? item, true, me.value?.directory);
      announce(sentence);
      if (stillOpen) leaveAfterAction(nextKey, sentence);
      return;
    }

    if (outcome.kind === "session_ended") {
      remoteSignOut();
      return;
    }
    if (outcome.kind === "needs_proof") {
      resetAnswerGuard();
      if (stillOpen) {
        setSubmitting(null);
        setShowPassword(true);
        setProofError(said(outcome.code));
      }
      return;
    }
    if (outcome.kind === "stale") {
      noteAnswerGiven();
      if (stillOpen) {
        setSubmitting(null);
        clearConfirmSecrets();
        setEndedBanner(said("held_call.stale"));
      }
      return;
    }
    if (outcome.kind === "gone") {
      noteAnswerGiven();
      if (stillOpen) {
        setSubmitting(null);
        clearConfirmSecrets();
        activeAskGone.value = true;
      }
      return;
    }
    resetAnswerGuard();
    if (stillOpen) {
      setSubmitting(null);
      setTopError(said(outcome.code));
    }
  };

  const handlePrimaryClick = async () => {
    if (busyRef.current || locked || fullState !== "ready" || isAnswerGuarded() || isCardGuarded()) return;
    setTopError(null);
    setProofError(null);

    if (!item.needs_proof) {
      noteAnswerGiven();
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
    if (busyRef.current || locked || fullState !== "ready" || isAnswerGuarded() || isCardGuarded()) return;
    if (!password) {
      setProofError("Enter your password.");
      confirmRef.current?.querySelector<HTMLInputElement>('input[type="password"]')?.focus();
      return;
    }
    if (ways.totp && !totp.trim()) {
      setProofError("Enter your authenticator code.");
      return;
    }
    noteAnswerGiven();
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
    if (busyRef.current || locked || isAnswerGuarded() || isMountGuarded() || (fullState === "ready" && isCardGuarded())) return;
    noteAnswerGiven();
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

  const activeShown = fullItem !== null && fullItem.id === item.id ? fullItem : null;
  const primaryLabel = heldCallPrimaryLabel(activeShown ?? item);
  const cappedReason = item.reason ? capReason(item.reason) : null;
  const goneAction = split
    ? hasOtherWaiting && onNextRequest
      ? { label: WAITING_WORDS.nextRequest, onClick: onNextRequest }
      : undefined
    : { label: "Back to Waiting", onClick: dismissGone };

  return (
    <div class="ask-detail held-detail">
      {gone ? (
        <div class="gone-banner-focus" ref={goneBannerRef} tabIndex={-1}>
          <Banner tone="info" action={goneAction}>
            {endedBanner ?? WAITING_WORDS.requestGone}
          </Banner>
        </div>
      ) : null}

      {activeShown !== null ? (
        <>
          <TouchSummary item={activeShown} />

          {cappedReason !== null ? <HeldReason name={item.agent.name} reason={cappedReason} /> : null}

          <HeldMore
            item={activeShown}
            moreOpen={moreOpen}
            setMoreOpen={setMoreOpen}
            rawOpen={rawOpen}
            setRawOpen={setRawOpen}
          />
        </>
      ) : (
        <>
          {fullState === "failed" ? (
            <Banner tone="failure" action={{ label: "Try again", onClick: () => setFetchAttempt(n => n + 1) }}>
              {WAITING_WORDS.fullLoadFailed}
            </Banner>
          ) : (
            <Spinner />
          )}
          {cappedReason !== null ? <HeldReason name={item.agent.name} reason={cappedReason} /> : null}
        </>
      )}
      {activeShown !== null && fullState === "failed" ? (
        <Banner tone="failure" action={{ label: "Try again", onClick: () => setFetchAttempt(n => n + 1) }}>
          {WAITING_WORDS.fullLoadFailed}
        </Banner>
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
            <Button
              kind="danger"
              type="submit"
              busy={submitting === "allow"}
              disabled={(locked && submitting !== "allow") || fullState !== "ready"}
              ariaDisabled={primaryGuarded}
            >
              {WAITING_WORDS.confirmSubmit}
            </Button>
            <Button kind="plain" disabled={locked} onClick={clearConfirmSecrets}>
              {WAITING_WORDS.confirmCancel}
            </Button>
          </div>
        </form>
      ) : null}

      {gone ? null : !(showPassword && !gone) ? (
        <div ref={footerRef} class={`held-footer${wide ? "" : " over-tabs"}${unpinned ? " unpinned" : ""}`}>
          <div class="ask-actions few">
            <Button
              kind={item.needs_proof ? "danger" : "primary"}
              busy={submitting === "allow"}
              disabled={(locked && submitting !== "allow") || fullState !== "ready"}
              ariaDisabled={primaryGuarded}
              onClick={() => void handlePrimaryClick()}
            >
              {primaryLabel}
            </Button>
            <Button
              kind="plain"
              busy={submitting === "refuse"}
              disabled={locked && submitting !== "refuse"}
              ariaDisabled={refuseGuarded}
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
            ariaDisabled={refuseGuarded}
            onClick={() => void handleRefuseClick()}
          >
            {WAITING_WORDS.dontAllow}
          </Button>
        </div>
      )}
    </div>
  );
}
