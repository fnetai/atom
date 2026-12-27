// UX10, FL1: plain-word author/agent provenance for Atoms rows, Explorer bar, Phone, and Inspector.
// Kept separate from `names.ts` so `atoms-store.ts` (and the Atoms entry chunk) never carry
// agent-label or confusable-name logic they do not call (SH4).

import { signal } from "@preact/signals";
import { onSignOutClean, plainShown } from "./announce";
import { api } from "./api";
import { resolvedUserOf } from "./names";
import { me } from "./state";

const knownAgents = signal<Record<string, string>>({});
let agentsLoaded = false;
let agentsLoading = false;
let gen = 0;

onSignOutClean(() => {
  gen++;
  knownAgents.value = {};
  agentsLoaded = false;
  agentsLoading = false;
});

function ensureMyAgents(): void {
  if (agentsLoaded || agentsLoading || me.value === null) return;
  agentsLoading = true;
  const now = gen;
  void api<{ agents: Array<{ id: string; label?: string; name?: string }> }>("/api/v1/me/agents", { passive: true }).then(res => {
    if (gen !== now) return;
    agentsLoading = false;
    if (res.ok && res.data !== null && Array.isArray(res.data.agents)) {
      agentsLoaded = true;
      const map: Record<string, string> = {};
      for (const ag of res.data.agents) {
        const label = typeof ag.label === "string" && ag.label.length > 0 ? ag.label : ag.name;
        if (typeof label === "string" && label.length > 0) map[ag.id] = label;
      }
      knownAgents.value = map;
    }
  });
}

export interface ChangedBy {
  /** True only when `updated_via` is absent and `updated_by` is the signed-in user's ID (never matched by label). */
  isYou: boolean;
  /** True whenever `updated_via` is present so compact places draw the agent sign before the name. */
  isAgent: boolean;
  /** True when compact places should prepend a visually-hidden `"agent "` before `short`. */
  hiddenAgent: boolean;
  /** Hover tooltip title for `.by-agent` (e.g. `"House helper, an agent"`, `"Mira's agent"`, `"Agent"`). */
  byTitle?: string;
  /** True while another person's name lookup is still in flight. */
  pending: boolean;
  /** Compact author label for List `By`, Explorer bar, Phone rows, and Phone sheet. */
  short: string;
  /** Raw author name for Inspector's `Changed` and `Created by` lines (caller applies `plainShown` before appending suffixes). */
  infoName: string;
  /** True when `infoName` is a named own agent so Inspector renders `", by <name>, an agent"`. */
  infoAnAgent?: boolean;
  /** True when `infoName` is another person's name so Inspector renders `", by <name>'s agent"`. */
  infoOwnersAgent?: boolean;
}

const IGNORABLE_RE = /\p{Default_Ignorable_Code_Point}|\u2800/gu;
const COMBINING_RE = /\p{Mn}/gu;
const CONF_FROM = "аеорсухіјѕνοαερτυχι";
const CONF_TO = "aeopcyxijsvoaeptuxi";
const CONF_RE = /[аеорсухіјѕνοαερτυχι]/g;
const RESERVED_PERSON_LABELS = new Set(["you", "someone else", "removed user", "avioos", "agent", "…", "..."]);

const mkBy = (
  short: string,
  infoName = short,
  flags?: { isYou?: boolean; isAgent?: boolean; hiddenAgent?: boolean; byTitle?: string; pending?: boolean; infoAnAgent?: boolean; infoOwnersAgent?: boolean },
): ChangedBy => ({
  isYou: false,
  isAgent: false,
  hiddenAgent: false,
  pending: false,
  short,
  infoName,
  ...flags,
  ...(flags?.byTitle !== undefined ? { byTitle: plainShown(flags.byTitle) } : {}),
});

function visibleName(raw: string): string {
  return raw.replace(IGNORABLE_RE, "").replace(/\s+/g, " ").trim();
}

function canonicalName(raw: string): string {
  return visibleName(raw.normalize("NFKC").normalize("NFD").replace(COMBINING_RE, ""))
    .toLowerCase()
    .replace(CONF_RE, ch => CONF_TO[CONF_FROM.indexOf(ch)] ?? ch);
}

// Greek upsilon can stand for "u" and, as a capital, for "y": where it is used, both letters count as one.
const oneUpsilon = (name: string) => name.replace(/y/g, "u");
const RESERVED_ONE_UPSILON = new Set([...RESERVED_PERSON_LABELS].map(oneUpsilon));
const EDGE_MARKS_RE = /^[\p{P}\s]+|[\p{P}\s]+$/gu;

function isReservedLabel(raw: string): boolean {
  const name = canonicalName(raw);
  const bare = name.replace(EDGE_MARKS_RE, "");
  if (RESERVED_PERSON_LABELS.has(name) || RESERVED_PERSON_LABELS.has(bare)) return true;
  return /[υΥ]/.test(raw) && RESERVED_ONE_UPSILON.has(oneUpsilon(bare));
}

/** Formats another person's display label, marking reserved names with ` (person)` and empty/invisible ones as `"Someone else"`. */
export function personLabelOf(raw: string): string {
  const vis = visibleName(raw);
  if (vis === "") return "Someone else";
  return isReservedLabel(raw) ? `${vis} (person)` : raw;
}

/**
 * UX10, FL1: plain-word author/agent provenance for Atoms rows, Explorer bar, Phone, and Inspector.
 * - Own edits omit `by` via `isYou: true` (checked strictly by ID, never by display string).
 * - Agents always set `isAgent: true` so compact places draw the small agent sign directly before
 *   the bare name; own agents whose normalized name matches a reserved label append `" (agent)"`
 *   (or stay `"Agent"` when the name itself is `"agent"`). Invisible agent names fall back to `"Agent"`.
 * - People whose visible name is empty fall back to `"Someone else"`, and people whose normalized,
 *   ignorable-stripped name matches a reserved word get `" (person)"` (including owner names in `"'s agent"`).
 * - Another person's name (and their agent) returns `pending: true` (`"…"`) while in flight.
 */
export function changedByOf(userId: string | null | undefined, via?: string | true): ChangedBy {
  if (via !== undefined) {
    if (me.value !== null && userId === me.value.id) {
      if (typeof via === "string") {
        const label = knownAgents.value[via];
        if (label !== undefined) {
          const vis = visibleName(label);
          if (vis === "") {
            return mkBy("Agent", "Agent", { isAgent: true, hiddenAgent: false, byTitle: "Agent" });
          }
          if (isReservedLabel(label)) {
            if (canonicalName(label) === "agent") {
              return mkBy("Agent", "Agent", { isAgent: true, hiddenAgent: false, byTitle: "Agent" });
            }
            return mkBy(`${vis} (agent)`, vis, { isAgent: true, hiddenAgent: false, byTitle: `${vis}, an agent`, infoAnAgent: true });
          }
          return mkBy(label, label, { isAgent: true, hiddenAgent: true, byTitle: `${vis}, an agent`, infoAnAgent: true });
        }
        if (!agentsLoaded) ensureMyAgents();
      }
      return mkBy("Agent", "Agent", { isAgent: true, hiddenAgent: false, byTitle: "Agent" });
    }
    if (userId !== undefined && userId !== null) {
      const resolved = resolvedUserOf(userId);
      if (resolved !== null) {
        const owner = resolved.fallback ? resolved.name : personLabelOf(resolved.name);
        return mkBy(`${owner}'s agent`, owner, { isAgent: true, hiddenAgent: false, byTitle: `${owner}'s agent`, infoOwnersAgent: true });
      }
      return mkBy("…", "…", { isAgent: true, hiddenAgent: false, pending: true });
    }
    return mkBy("Agent", "Agent", { isAgent: true, hiddenAgent: false, byTitle: "Agent" });
  }
  if (userId === undefined) return mkBy("");
  if (userId === null) return mkBy("avioos");
  if (me.value !== null && userId === me.value.id) return mkBy("", "", { isYou: true });
  const resolved = resolvedUserOf(userId);
  if (resolved !== null) {
    return mkBy(resolved.fallback ? resolved.name : personLabelOf(resolved.name));
  }
  return mkBy("…", "…", { pending: true });
}
