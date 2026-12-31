// SR17: unit tests for pure-TS Porter2 English word-form expansion.

import { describe, expect, test } from "bun:test";
import {
  ENGLISH_FORMS_CAP,
  englishFormQueryPlan,
  englishFormsOf,
  ftsFormsQueryOf,
  isEnglishWordEligible,
  pgTsFormsQueryOf,
  porter2Stem,
  reduceSearchWords,
} from "./english";
import { strip, wordsOf } from "./fold";

describe("SR17: English word-form expansion (query-time Porter2)", () => {
  test("porter2Stem agrees on regular English inflections and derivations", () => {
    const pairs: [string, string][] = [
      ["deploying", "deployments"],
      ["deploy", "deployment"],
      ["migrating", "migrations"],
      ["encrypting", "encryption"],
      ["backups", "backup"],
      ["sanitizing", "sanitization"],
      ["rotations", "rotating"],
      ["revocations", "revocation"],
      ["checkpointing", "checkpoint"],
      ["quantized", "quantization"],
      ["pruning", "prune"],
      ["simmered", "simmer"],
      ["policy", "policies"],
      ["running", "run"],
      ["stopping", "stop"],
      ["coding", "code"],
      ["filing", "file"],
      ["saving", "save"],
      ["archiving", "archive"],
      ["provisions", "provisioning"],
      ["recoveries", "recovery"],
      ["reconciled", "reconcile"],
      ["indexing", "indexes"],
      ["consolidating", "consolidated"],
      ["caching", "cached"],
      ["forecasting", "forecasts"],
      ["lies", "lying"],
      ["lied", "lying"],
      ["ties", "tying"],
      ["tied", "tying"],
      ["dies", "dying"],
      ["died", "dying"],
    ];
    for (const [a, b] of pairs) {
      expect([a, b, porter2Stem(a), porter2Stem(b)]).toEqual([a, b, porter2Stem(a), porter2Stem(a)]);
    }
    // Irregular form is intentionally NOT equated.
    expect(porter2Stem("ran")).not.toBe(porter2Stem("running"));
  });

  test("isEnglishWordEligible accepts plain English words and rejects identifiers, short words, and non-ASCII", () => {
    expect(isEnglishWordEligible("deploying")).toBe(true);
    expect(isEnglishWordEligible("Deploying")).toBe(true);
    expect(isEnglishWordEligible("run")).toBe(false);
    expect(isEnglishWordEligible("mapTextRange")).toBe(false);
    expect(isEnglishWordEligible("SEARCH_FOLD_VERSION")).toBe(false);
    expect(isEnglishWordEligible("PASSAGE_LIMIT")).toBe(false);
    expect(isEnglishWordEligible("fold-text.ts")).toBe(false);
    expect(isEnglishWordEligible("café")).toBe(false);
    expect(isEnglishWordEligible("öğrenci")).toBe(false);
    expect(isEnglishWordEligible("Işık")).toBe(false);
    expect(isEnglishWordEligible("straße")).toBe(false);
    expect(isEnglishWordEligible("v2ray")).toBe(false);
  });

  test("englishFormsOf prioritizes plain suffixes within ENGLISH_FORMS_CAP (24) and excludes irregulars", () => {
    const deploy = englishFormsOf("deploying")!;
    expect(deploy.forms.length).toBeLessThanOrEqual(ENGLISH_FORMS_CAP);
    expect(deploy.forms).toContain("deploy");
    expect(deploy.forms).toContain("deployed");
    expect(deploy.forms).toContain("deployment");
    expect(deploy.forms).toContain("deployments");
    expect(deploy.forms.some(f => f.includes("deployize"))).toBe(false);

    const running = englishFormsOf("running")!;
    expect(running.forms).toContain("run");
    expect(running.forms).toContain("runs");
    expect(running.forms).toContain("running");
    expect(running.forms).not.toContain("ran");
    expect(running.forms).not.toContain("runtime");
    expect(running.forms).not.toContain("runner");
    expect(running.forms).not.toContain("runbook");

    expect(englishFormsOf("policies")!.forms).toContain("policy");
    expect(englishFormsOf("coding")!.forms).toContain("code");
    expect(englishFormsOf("filing")!.forms).toContain("file");
    expect(englishFormsOf("saving")!.forms).toContain("save");
    expect(englishFormsOf("sanitizing")!.forms).toContain("sanitization");
    expect(englishFormsOf("quantized")!.forms).toContain("quantization");
    expect(englishFormsOf("revocations")!.forms).toContain("revocation");
    expect(englishFormsOf("lies")!.forms).toContain("lying");
    expect(englishFormsOf("ties")!.forms).toContain("tying");
    expect(englishFormsOf("dies")!.forms).toContain("dying");
    expect(englishFormsOf("lies")!.forms).not.toContain("li");
  });

  test("136 regular English word families across all classes: every plain form finds every other (0 missed)", () => {
    const families: string[][] = [
      // -ate verbs (15)
      ["validate", "validates", "validated", "validating"],
      ["delegate", "delegates", "delegated", "delegating"],
      ["allocate", "allocates", "allocated", "allocating"],
      ["replicate", "replicates", "replicated", "replicating"],
      ["activate", "activates", "activated", "activating"],
      ["operate", "operates", "operated", "operating"],
      ["estimate", "estimates", "estimated", "estimating"],
      ["isolate", "isolates", "isolated", "isolating"],
      ["consolidate", "consolidates", "consolidated", "consolidating"],
      ["generate", "generates", "generated", "generating"],
      ["evaluate", "evaluates", "evaluated", "evaluating"],
      ["migrate", "migrates", "migrated", "migrating"],
      ["rotate", "rotates", "rotated", "rotating"],
      ["coordinate", "coordinates", "coordinated", "coordinating"],
      ["terminate", "terminates", "terminated", "terminating"],
      // -ion nouns/verbs (12)
      ["position", "positions", "positioned", "positioning"],
      ["condition", "conditions", "conditioned", "conditioning"],
      ["partition", "partitions", "partitioned", "partitioning"],
      ["provision", "provisions", "provisioned", "provisioning"],
      ["question", "questions", "questioned", "questioning"],
      ["function", "functions", "functioned", "functioning"],
      ["mention", "mentions", "mentioned", "mentioning"],
      ["section", "sections", "sectioned", "sectioning"],
      ["action", "actions", "actioned", "actioning"],
      ["transition", "transitions", "transitioned", "transitioning"],
      ["commission", "commissions", "commissioned", "commissioning"],
      ["champion", "champions", "championed", "championing"],
      // -ence / -ance (12)
      ["reference", "references", "referenced", "referencing"],
      ["balance", "balances", "balanced", "balancing"],
      ["advance", "advances", "advanced", "advancing"],
      ["enhance", "enhances", "enhanced", "enhancing"],
      ["influence", "influences", "influenced", "influencing"],
      ["sequence", "sequences", "sequenced", "sequencing"],
      ["evidence", "evidences", "evidenced", "evidencing"],
      ["licence", "licences", "licenced", "licencing"],
      ["sentence", "sentences", "sentenced", "sentencing"],
      ["silence", "silences", "silenced", "silencing"],
      ["distance", "distances", "distanced", "distancing"],
      ["finance", "finances", "financed", "financing"],
      // -er / -or (12)
      ["filter", "filters", "filtered", "filtering"],
      ["render", "renders", "rendered", "rendering"],
      ["trigger", "triggers", "triggered", "triggering"],
      ["buffer", "buffers", "buffered", "buffering"],
      ["register", "registers", "registered", "registering"],
      ["deliver", "delivers", "delivered", "delivering"],
      ["recover", "recovers", "recovered", "recovering"],
      ["discover", "discovers", "discovered", "discovering"],
      ["monitor", "monitors", "monitored", "monitoring"],
      ["order", "orders", "ordered", "ordering"],
      ["enter", "enters", "entered", "entering"],
      ["offer", "offers", "offered", "offering"],
      // -le (12)
      ["handle", "handles", "handled", "handling"],
      ["enable", "enables", "enabled", "enabling"],
      ["disable", "disables", "disabled", "disabling"],
      ["schedule", "schedules", "scheduled", "scheduling"],
      ["compile", "compiles", "compiled", "compiling"],
      ["bundle", "bundles", "bundled", "bundling"],
      ["toggle", "toggles", "toggled", "toggling"],
      ["sample", "samples", "sampled", "sampling"],
      ["throttle", "throttles", "throttled", "throttling"],
      ["settle", "settles", "settled", "settling"],
      ["reconcile", "reconciles", "reconciled", "reconciling"],
      ["scale", "scales", "scaled", "scaling"],
      // -y (12)
      ["agency", "agencies"],
      ["policy", "policies"],
      ["entry", "entries"],
      ["story", "stories"],
      ["query", "queries", "queried", "querying"],
      ["retry", "retries", "retried", "retrying"],
      ["verify", "verifies", "verified", "verifying"],
      ["modify", "modifies", "modified", "modifying"],
      ["notify", "notifies", "notified", "notifying"],
      ["apply", "applies", "applied", "applying"],
      ["copy", "copies", "copied", "copying"],
      ["deploy", "deploys", "deployed", "deploying"],
      // -ize / -ise (10)
      ["sanitize", "sanitizes", "sanitized", "sanitizing"],
      ["optimize", "optimizes", "optimized", "optimizing"],
      ["organize", "organizes", "organized", "organizing"],
      ["normalize", "normalizes", "normalized", "normalizing"],
      ["serialize", "serializes", "serialized", "serializing"],
      ["authorize", "authorizes", "authorized", "authorizing"],
      ["quantize", "quantizes", "quantized", "quantizing"],
      ["prioritize", "prioritizes", "prioritized", "prioritizing"],
      ["advertise", "advertises", "advertised", "advertising"],
      ["promise", "promises", "promised", "promising"],
      // -ss / -ch / -sh / -x (12)
      ["process", "processes", "processed", "processing"],
      ["access", "accesses", "accessed", "accessing"],
      ["compress", "compresses", "compressed", "compressing"],
      ["watch", "watches", "watched", "watching"],
      ["match", "matches", "matched", "matching"],
      ["patch", "patches", "patched", "patching"],
      ["fetch", "fetches", "fetched", "fetching"],
      ["switch", "switches", "switched", "switching"],
      ["publish", "publishes", "published", "publishing"],
      ["refresh", "refreshes", "refreshed", "refreshing"],
      ["index", "indexes", "indexed", "indexing"],
      ["search", "searches", "searched", "searching"],
      // Doubled consonants (10)
      ["commit", "commits", "committed", "committing"],
      ["submit", "submits", "submitted", "submitting"],
      ["permit", "permits", "permitted", "permitting"],
      ["admit", "admits", "admitted", "admitting"],
      ["occur", "occurs", "occurred", "occurring"],
      ["refer", "refers", "referred", "referring"],
      ["prefer", "prefers", "preferred", "preferring"],
      ["transfer", "transfers", "transferred", "transferring"],
      ["debug", "debugs", "debugged", "debugging"],
      ["plan", "plans", "planned", "planning"],
      // British & American -l (10)
      ["cancel", "cancels", "canceled", "canceling", "cancelled", "cancelling"],
      ["label", "labels", "labeled", "labeling", "labelled", "labelling"],
      ["model", "models", "modeled", "modeling", "modelled", "modelling"],
      ["travel", "travels", "traveled", "traveling", "travelled", "travelling"],
      ["signal", "signals", "signaled", "signaling", "signalled", "signalling"],
      ["control", "controls", "controlled", "controlling"],
      ["channel", "channels", "channeled", "channeling", "channelled", "channelling"],
      ["tunnel", "tunnels", "tunneled", "tunneling", "tunnelled", "tunnelling"],
      ["total", "totals", "totaled", "totaling", "totalled", "totalling"],
      ["level", "levels", "leveled", "leveling", "levelled", "levelling"],
      // Noun -ing plurals (6)
      ["meeting", "meetings"],
      ["building", "buildings"],
      ["setting", "settings"],
      ["mapping", "mappings"],
      ["logging", "loggings"],
      ["routing", "routings"],
      // -o nouns (6), -ee / -ue verbs (3), additional doubled verbs (4)
      ["video", "videos"],
      ["photo", "photos"],
      ["memo", "memos"],
      ["logo", "logos"],
      ["scenario", "scenarios"],
      ["macro", "macros"],
      ["agree", "agrees", "agreed", "agreeing"],
      ["guarantee", "guarantees", "guaranteed", "guaranteeing"],
      ["continue", "continues", "continued", "continuing"],
      ["format", "formats", "formatted", "formatting"],
      ["begin", "begins", "beginning"],
      ["equip", "equips", "equipped", "equipping"],
      ["program", "programs", "programmed", "programming"],
    ];
    expect(families.length).toBeGreaterThanOrEqual(100);
    const misses: string[] = [];
    for (const fam of families) {
      for (const a of fam) {
        const res = englishFormsOf(a);
        expect(res).not.toBeNull();
        expect(res!.forms.length).toBeLessThanOrEqual(ENGLISH_FORMS_CAP);
        for (const b of fam) {
          if (a === b) continue;
          if (!res!.forms.includes(b)) misses.push(`${a} -> ${b}`);
        }
      }
    }
    expect(misses).toEqual([]);

    // Words that must NOT find each other (irregulars, unrelated words, and junk shapes).
    const negatives: [string, string][] = [
      ["running", "ran"],
      ["running", "runtime"],
      ["running", "runner"],
      ["running", "runbook"],
      ["writing", "wrote"],
      ["going", "went"],
      ["buying", "bought"],
      ["seeing", "saw"],
      ["making", "made"],
      ["finding", "found"],
      ["keeping", "kept"],
      ["building", "buildout"],
      ["validate", "invalid"],
      ["validate", "validded"],
      ["validate", "validization"],
      ["deploy", "deployization"],
      ["deploy", "delay"],
      ["reference", "prefer"],
      ["reference", "referendum"],
      ["agency", "agent"],
      ["cancel", "cancer"],
      ["position", "poster"],
      ["sanitise", "sanitisize"],
      ["sanitise", "sanitisization"],
      ["normalise", "normalisization"],
      ["past", "paste"],
      ["suffer", "sufferred"],
      ["budget", "budgetted"],
      ["local", "localled"],
    ];
    for (const [a, b] of negatives) {
      expect([a, b, englishFormsOf(a)?.forms.includes(b) ?? false]).toEqual([a, b, false]);
    }
  });

  test("englishFormQueryPlan expands eligible words while keeping identifiers and non-ASCII exact", () => {
    const q = "deploying mapTextRange café";
    const qWords = wordsOf(strip(q));
    const plan = englishFormQueryPlan(q, qWords)!;
    expect(plan.slots[0]!.formsSet).not.toBeNull();
    expect(plan.slots[1]!.formsSet).toBeNull();
    expect(plan.slots[2]!.formsSet).toBeNull();
    expect(ftsFormsQueryOf(plan)).toContain('"deployment"');
    expect(ftsFormsQueryOf(plan)).toContain('"maptextrange"');
    expect(pgTsFormsQueryOf(plan)).toContain("'deployment'");
    expect(pgTsFormsQueryOf(plan)).toContain("'maptextrange'");

    // Pure non-ASCII or identifier query returns null (no forms tier needed).
    expect(englishFormQueryPlan("öğrenci ışık", wordsOf(strip("öğrenci ışık")))).toBeNull();
    expect(englishFormQueryPlan("SEARCH_FOLD_VERSION", wordsOf(strip("SEARCH_FOLD_VERSION")))).toBeNull();
  });

  test("ftsFormsQueryOf and pgTsFormsQueryOf preserve last-word prefix on the typed word only", () => {
    const q = "deploying running";
    const plan = englishFormQueryPlan(q, wordsOf(strip(q)))!;
    const fts = ftsFormsQueryOf(plan);
    const pg = pgTsFormsQueryOf(plan);
    // First slot is not prefix; last slot keeps prefix only on exact typed word "running", never "run"*.
    expect(fts).toContain('("deploying" OR ');
    expect(fts).toContain(') AND ("running"* OR ');
    expect(fts).toContain('"run"');
    expect(fts).not.toContain('"run"*');
    expect(pg).toContain("('deploying' | ");
    expect(pg).toContain("('running':* | ");
    expect(pg).toContain("'run'");
    expect(pg).not.toContain("'run':*");
  });

  test("SR7: reduceSearchWords drops function words, keeps negation/direction/may/it/us/will, keeps all-function queries, and truncates past 8", () => {
    expect(reduceSearchWords(wordsOf(strip("cancel a run")))).toEqual({
      words: ["cancel", "run"],
      droppedFunctionWords: true,
    });
    expect(reduceSearchWords(wordsOf(strip("to be")))).toEqual({
      words: ["to", "be"],
      droppedFunctionWords: false,
    });
    expect(reduceSearchWords(wordsOf(strip("not out up off down all one")))).toEqual({
      words: ["not", "out", "up", "off", "down", "all", "one"],
      droppedFunctionWords: false,
    });
    expect(reduceSearchWords(wordsOf(strip("may 2026")))).toEqual({
      words: ["may", "2026"],
      droppedFunctionWords: false,
    });
    expect(reduceSearchWords(wordsOf(strip("it budget")))).toEqual({
      words: ["it", "budget"],
      droppedFunctionWords: false,
    });
    expect(reduceSearchWords(wordsOf(strip("us tax will")))).toEqual({
      words: ["us", "tax", "will"],
      droppedFunctionWords: false,
    });
    expect(reduceSearchWords(wordsOf(strip("give a colleague a url to what i am looking at")))).toEqual({
      words: ["give", "colleague", "url", "looking"],
      droppedFunctionWords: true,
    });
    expect(reduceSearchWords(wordsOf(strip("w1 w2 w3 w4 w5 w6 w7 w8 w9 w10")))).toEqual({
      words: ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8"],
      droppedFunctionWords: false,
    });
  });
});
