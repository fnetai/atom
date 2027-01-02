---
tags:
  - atom
  - contract
  - rules
  - tests
  - index

summary: |
  What Atom does is written as rules: each has an id such as H7, one sentence, and a test with
  the same id. A rule is old (the old Atom keeps it; checked against it) or new (decided for the
  new Atom). This document says how the rules are kept, how to run them, and where the old Atom
  differs.

queries:
  # Questions
  - "What is the contract of Atom?"
  - "How do I know what Atom is supposed to do?"
  - "What does old and new mean on a rule of Atom?"
  - "Where does the old Atom differ from the new one?"
  - "How do I run the contract tests of Atom?"

  # Noun/keyword phrases
  - "Atom contract"
  - "contract(subject)"
  - "Model interface"
  - "contract/rules"
  - "rule ids R H P S ST G A W T"
  - "kind old, kind new"
  - "ATOM_ORACLE_URL"
  - "ATOM_ORACLE_ASK_NEW"

  # Imperative/task forms
  - "Run the contract of Atom"
  - "Put an implementation of Atom under the contract"
  - "Find the rule behind a failing contract test"
  - "Add a rule to the contract of Atom"

  # Symptoms
  - "A test named like H7 or P4 fails"
  - "moving an atom under itself never returns in the old Atom"
  - "the old Atom answers null with HTTP 200"
---

# The contract of Atom

What Atom does, written as rules. A rule has an id (`H7`), one sentence, and a test with
the same id in `contract/rules/`. The kernel of this repository (`src/kernel/`) passes them.

The rules are written against one interface, `Model` (`contract/model.ts`). Anything that
implements it can be put under them with `contract(subject)`. Its writes take who asked
(`Asked`): a user's id, or an agent with the user it acts for (`the-agents.md`, The interface);
an `Atom` says `created_via` and `updated_via`, and a `Change` `for` and `allowed_by`, only where
an agent wrote. The old Atom has no agents: its `Model` (`oracle/model.ts`) takes who asked as its
user alone, so the rules taken from it are asked of it unchanged.

## Old and new

Each rule is one of two kinds.

| Kind | Means | Checked against |
| --- | --- | --- |
| old | The old Atom keeps this rule; it is taken from there. | the old Atom (`oracle/`) and the new one |
| new | Decided for the new Atom. The old one does not keep it. | the new one |

The old Atom is the reference for its **model**: the record, the hierarchy, who may do
what, the snapshot. It is not the reference for its HTTP API, which is not carried over.

## Chapters

| Chapter | Rules | Tests |
| --- | --- | --- |
| [The record](the-record.md) | R1 to R14 | `contract/rules/record.ts` |
| [The hierarchy](the-hierarchy.md) | H1 to H20 | `contract/rules/hierarchy.ts` |
| [Permissions](permissions.md) | P1 to P23 | `contract/rules/permissions.ts` |
| [The snapshot](the-snapshot.md) | S1 to S5 | `contract/rules/snapshot.ts` |
| [The seed's upgrades](the-seed-upgrades.md) | SU1 to SU9 | `src/server/seed-upgrades.test.ts` |
| [Search, made excellent](the-search.md) | SR1 to SR17 | `src/kernel/fold.test.ts`, `src/kernel/find.test.ts`, `src/kernel/text.test.ts`, `src/kernel/english.test.ts`, `src/kernel/postgres.test.ts`, `src/server/search.test.ts`, `src/server/mcp.test.ts`, `src/server/shell-find.test.ts`, `src/server/shell-design.test.ts`, `src/kernel/store.test.ts` |
| [Meaning, relations, and `query`](the-meaning-and-relations.md) | SM1 to SM17, GR1 to GR10 (built: format 18 edges, waking, sweep, daily round, `links`/`backlinks`/`related`, MCP `atom_backlinks`/`atom_related`, Info sections including `Replaced by` and `Takes the place of`, Read-mode newer-note strip, pressable note links and `supersedes` head links in Info and the reader, format 19 vector storage/`VectorIndex`/`vec-scan`/`embedder`/`passages`, background `VecFiller`/`VecSync`, server `VecRuntime`, `POST /api/v1/query`, MCP `query`, Settings › Search by meaning with `/api/v1/system/meaning*`, `AVIOOS_MEANING_*`, shell-wide one-time notice, `⌘K` "Close in meaning" and `A newer note takes its place` detail, and format 20 `atom_tag` with `GET /api/v1/tags`, `GET /api/v1/tags/notes` (`common: boolean`), rarest shared tag in `Related` (`Both tagged “…”`), `#` tag mode in Search, pressable tag chips in Info and the reader, and `folder_tags` in MCP `tree`) | `src/server/links.test.ts`, `src/server/links-wake.test.ts`, `src/server/links-sweep.test.ts`, `src/server/links-read.test.ts`, `src/server/tags.test.ts`, `src/server/shell-tags.test.ts`, `src/server/shell-bonds.test.ts`, `src/server/shell-inspector-links.test.ts`, `src/server/shell-frame-wiki-links.test.ts`, `src/server/shell-wiki-links.test.ts`, `src/kernel/tags.test.ts`, `src/kernel/quotes.test.ts`, `src/shared/supersedes.test.ts`, `src/server/bonds.test.ts`, `src/kernel/vec-store.test.ts`, `src/kernel/vec-scan.test.ts`, `src/kernel/vec/embedder.test.ts`, `src/kernel/vec/calibration.test.ts`, `src/kernel/vec/filler.test.ts`, `src/kernel/query-words.test.ts`, `src/server/vec/runtime.test.ts`, `src/server/vec/meaning.test.ts`, `src/server/shell-meaning.test.ts`, `src/server/shell-find-meaning.test.ts`, `src/server/query.test.ts`, `src/kernel/postgres.test.ts` |
| [Installing, updating and removing avioos](the-distribution.md) | DI1 to DI15 (built) | `src/cli/*.test.ts`, `src/server/updates.test.ts` |
| [The release trains](the-release-trains.md) | RT1 to RT12 (built; merge queue on since 2026-12-17) | `scripts/ci/{tier,changelog,workflows}.test.ts`, `scripts/release/{dev-due,train}.test.ts`, `src/kernel/kernel.test.ts`, `src/server/testing/chrome.test.ts` |
| [The owner](the-owner.md) | OW1 to OW16 (built) | `src/server/{welcome,approvals,shell-welcome,shell-words}.test.ts`, `src/cli/{cli,owner,words}.test.ts` |
| [Agents](the-agents.md) | AG1 to AG17 (built) | `src/server/{agents,agent-rate,agent-activity,approvals,held-calls,held-asks,notifications,shell-asks,shell-agents,shell-words,cluster}.test.ts`, `src/cli/{agent,bundle}.test.ts`, `scripts/ci/workflows.test.ts`, `contract/rules/changes.ts` |
| [The cloud](the-cloud.md) | CL1 to CL16 (built) | `src/cli/export.test.ts`, `src/cli/release.test.ts`, `src/kernel/store.test.ts`, `src/server/settings.test.ts`, `src/server/serve.test.ts`, `src/server/files-object.test.ts`, `src/server/probes.test.ts`, `src/server/watch.test.ts`, `src/server/runner.test.ts`, `src/kernel/postgres.test.ts` (`AVIOOS_TEST_POSTGRES`), `src/server/cluster.test.ts` (`AVIOOS_TEST_POSTGRES`), `scripts/cluster/rehearsal.test.ts` (`AVIOOS_TEST_CLUSTER=1`, `AVIOOS_TEST_POSTGRES`) |
| [The store and its upgrades](the-store-and-its-upgrades.md) | ST1 to ST19 | `src/kernel/store.test.ts`, `src/cli/export.test.ts` (ST8), `src/kernel/postgres.test.ts` (ST9 PostgreSQL, `AVIOOS_TEST_POSTGRES`) |
| [Who is asking](who-is-asking.md) | A1 to A56 | `src/server/*.test.ts` for A1 to A56 (A56 in `src/server/system.test.ts`), and `src/cli/export.test.ts` for A35's snapshot (`ST8`) |
| [The API](the-api.md) | W1 to W24 | `src/server/*.test.ts` for W1 to W19, W21 to W24 (`list-fairness.test.ts` for W24, P11, P20); W20 when a second version of the API comes |
| [The types](the-types.md) | T1 to T15 | `src/server/types.test.ts` for T1 to T13; `contract/rules/types.ts` for T14 (its plans in `src/kernel/store.test.ts`); T15 has no test of its own: the server's own writes go to the kernel, not through the checks |
| [The registry](the-registry.md) | G1 to G23 | `src/server/registry.test.ts` for G1 to G15, G22 and G23, with `src/server/ranges.test.ts` for the versions and ranges of G3 and G14; `src/server/files.test.ts` for G16 to G21, with `src/server/tar.test.ts` for what an archive may hold (G18) |
| [The gateway](the-gateway.md) | GW1 to GW17 | `src/server/gateway.test.ts` for GW1, GW2, GW17, GW5, GW6, GW8, GW16, what GW9, GW10 and GW13 ask of a write, and the seed of GW7; `src/server/gateway-answers.test.ts` for GW3, GW4, GW7, GW13 and GW15's order as far as a redirect; `src/server/gateway-files.test.ts` for what GW9 asks at a request, GW10 to GW12, GW14, the rest of GW15 and what a covered path means for files (GW4) |
| [The flows Atom runs](the-flows-atom-runs.md) | F1 to F14 | `src/server/flows.test.ts` for F1 to F4, what F13 says of `served` and the permission of F14; `src/server/flows-ending.test.ts` for how F6 ends a process; `src/server/flows-run.test.ts` for F5 to F12, the order of F13 and the settings of F14 |
| [The processes](the-processes.md) | PT1, PT2, PT3, PT12, PT13, PT14, PT16 built (Part 2); PT15 on hold; Part 3 (#293): PT7 live tree memory, enriched AC5 trees API, and session-only End built; PT6 output and PT7 shell UI designed (PT4, PT5, PT8–PT11 in Parts 4–5) | Built: `src/server/processes.test.ts` (PT1, PT2, PT3, PT7, PT12, PT13, PT14), `src/server/flows-ending.test.ts` (PT3), `src/server/activity.test.ts` (PT1, PT7, AC5), `src/server/runner.test.ts` (PT1, PT3, PT7, CL11, CL12), `src/server/cluster.test.ts` (PT7, CL10), `src/cli/cli.test.ts` (PT3 DI5, PT12, PT16). Planned (Part 3 steps 4–5): `src/server/{processes,activity,runner,shell-activity,shell-people}.test.ts` (PT6, PT7 shell). On hold: `src/server/{processes,one-program}.test.ts` (PT15) |
| [The triggers](the-triggers.md) | TR1 to TR14 | `src/server/triggers.test.ts` |
| [The triggers by a change](the-triggers-by-a-change.md) | TR15 to TR24 | `src/server/triggers-by-change.test.ts` |
| [The runs that wait](the-runs-that-wait.md) | RN1 to RN19 | `src/server/runs.test.ts` |
| [The shell and its apps](the-shell-and-its-apps.md) | SH1 to SH22 | `src/server/apps.test.ts`, `src/server/apps-opening.test.ts` (SH10, SH15, SH16), `src/server/opened.test.ts`, `src/server/shell.test.ts`, `src/server/one-program.test.ts`, `src/server/shell-reading.test.ts`, `src/server/shell-live.test.ts`, `src/server/shell-proof-fixes.test.ts`, `src/server/shell-consent.test.ts` |
| [The shell's screens](the-shell-screens.md) | SC1 to SC13 | `src/kernel/find.test.ts`, `src/kernel/fold.test.ts`, `src/server/names.test.ts`, `src/server/search.test.ts`, `src/server/shell.test.ts`, `src/server/shell-addresses.test.ts`, `src/server/shell-sites.test.ts`, `src/server/shell-find.test.ts`, `src/server/shell-tags.test.ts`, `src/server/shell-reading.test.ts`, `src/server/shell-plain-faults.test.ts`, `src/server/shell-you-settings.test.ts` (SC3) |
| [Live updates](the-live-updates.md) | LV1 to LV10 | `src/server/watch.test.ts`, `src/server/one-program.test.ts`, `src/server/shell-live.test.ts`, `src/server/shell-plain-faults.test.ts`, `src/server/shell-virtual-list.test.ts`, `src/server/shell-consent.test.ts`, `src/server/shell-focus-state.test.ts` |
| [The shell changes atoms](the-shell-changes-atoms.md) | MK1 to MK13 | `src/server/shell-changes.test.ts`, `src/server/shell-atoms-actions.test.ts`, `src/server/shell-late-focus.test.ts`, `src/server/shell-design.test.ts`, `src/server/shell-consent.test.ts` |
| [What waits for a person (Asks)](the-asks.md) | AS1 to AS14 | `src/server/asks.test.ts` (AS1 to AS10); `src/server/held-asks.test.ts` (AG14); `src/server/shell-asks.test.ts`, `src/server/shell-asks-lazy.test.ts`, `src/server/shell-when.test.ts`, `src/server/shell-design.test.ts` (AS11 to AS14) |
| [Activity](the-activity.md) | AC1 to AC12 | `src/server/activity.test.ts`, `src/server/one-program.test.ts` (AC1 to AC7); `src/server/shell-activity.test.ts`, `src/server/shell-people.test.ts`, `src/server/shell-design.test.ts`, `src/server/shell.test.ts`, `src/server/shell-find.test.ts`, `src/server/shell-frame.test.ts`, `src/server/shell-asks.test.ts` (AC8 to AC12) |
| [The vault](the-vault.md) | VT1 to VT17 | `src/server/vault.test.ts` (VT1 to VT10, VT12 to VT16); `src/server/shell-vault.test.ts` (VT9, VT11, VT17) |
| [The MCP server](the-mcp-server.md) | MC1 to MC12 (built: Streamable HTTP `/mcp`, `avioos mcp`, read & write tools, `file_read`/`file_write`/`tree`/`grep`, `flow_list`, `flow_run`, `atom://<id>` resources & LV subscriptions, MC8 bans, MC9 framing) | `src/server/mcp.test.ts`, `src/server/mcp-files.test.ts`, `src/cli/mcp.test.ts` |
| [One tree and Files](the-files.md) | FL1 to FL19 (Parts 1–6b built: Info vs Content `FL1`, hidden system roots & `user.prefs` `FL2`/`FL10` seed rev 15, locked protected folders `FL3`/`FL4` completing `#193`, `atom.file*` types, bounded YAML/JSON parsing, fail-closed `config.schema`, and Format 12 search indexing `FL5`–`FL10`, MCP `file_read`/`file_write`/`tree`/`grep` & batched `KernelReader` scans `FL11`–`FL12`, built-in `@avioos/{text,json,yaml}` apps, deterministic macro embedding, manifest-verified `builtin: true` marks, Format 13 / seed rev 17 `FL13`–`FL15`, `@avioos/markdown` `FL16` completing `#195`, and shared Markdown properties in reader & Info with persisted `show_properties` `FL19`; `FL17` links in `the-meaning-and-relations.md`) | `src/server/prefs.test.ts`, `src/server/protected.test.ts`, `src/server/files-type.test.ts`, `src/server/mcp-files.test.ts`, `src/server/builtin-apps.test.ts`, `src/server/shell-markdown.test.ts`, `src/server/shell-properties.test.ts`, `src/server/shell-properties-switch.test.ts`, `src/server/shell-properties-e2e.test.ts`, `scripts/ci/builtin-pins.test.ts`, `src/kernel/text.test.ts`, `src/kernel/store.test.ts`, `src/kernel/postgres.test.ts`, `src/server/seed-upgrades.test.ts`, `src/server/one-program.test.ts`, `src/server/shell-reading.test.ts`, `src/server/shell-places.test.ts`, `src/server/shell-vault.test.ts`, `src/server/shell-find.test.ts` (Parts 1–6b; `FL17` in `the-meaning-and-relations.md`) |
| [The shell, made for people](the-shell-for-people.md) | UX1 to UX19 | `src/server/shell-people.test.ts`, `src/server/shell-atoms-views.test.ts`, `src/server/shell-atoms-actions.test.ts`, `src/server/shell-parts-page.test.ts`, `src/server/shell-design.test.ts`, `src/server/shell-list-detail.test.ts`, `src/server/shell-places.test.ts`, `src/server/shell-sites.test.ts`, `src/server/shell-vault.test.ts`, `src/server/shell-find.test.ts`, `src/server/shell-reading.test.ts`, `src/server/shell-when.test.ts`, `src/server/shell-addresses.test.ts`, `src/server/shell-asks.test.ts`, `src/server/apps.test.ts`, `src/server/shell-plain-faults.test.ts`, `src/server/shell-titles.test.ts`, `src/server/shell-focus-state.test.ts`, `src/server/shell-focus-part.test.ts`, `src/server/shell-focus-layout.test.ts`, `src/server/shell-focus-shell.test.ts`, `src/server/shell-focus-atoms.test.ts`, `src/server/shell-focus-geometry.test.ts`, `src/server/shell-focus-wrapper.test.ts`, `src/server/shell-focus-entry.test.ts`, `src/server/shell-focus-views.test.ts`, `src/server/shell-review-leftovers.test.ts` |
| [The frame of the shell on a wide screen](the-shell-frame.md) | UX20 to UX23 | `src/server/shell-frame.test.ts`, `src/server/shell-panes.test.ts`, `src/server/shell-columns-panes.test.ts`, `src/server/shell-list-split.test.ts`, `src/server/shell-split.test.ts`, `src/server/shell-same-place.test.ts`, `src/server/shell-asks.test.ts`, `src/server/shell-home.test.ts` |
| [The patterns](the-patterns.md) | PA1 to PA7 | `src/server/shell-sheet.test.ts`, `src/server/shell-changes.test.ts`, `src/server/shell-changing-actions.test.ts`, `src/server/shell-atoms-actions.test.ts`, `src/server/shell-atoms-views.test.ts`, `src/server/shell-late-focus.test.ts`, `src/server/shell-places.test.ts`, `src/server/shell-plain-faults.test.ts`, `src/server/shell-opening-owner.test.ts`, `src/server/shell-consent.test.ts`, `src/server/shell-list-detail.test.ts`, `src/server/shell-parts-page.test.ts`, `src/server/shell-patterns.test.ts`, `src/server/shell-focus-state.test.ts`, `src/server/shell-focus-part.test.ts`, `src/server/shell-focus-layout.test.ts`, `src/server/shell-focus-shell.test.ts`, `src/server/shell-focus-atoms.test.ts`, `src/server/shell-focus-geometry.test.ts`, `src/server/shell-focus-wrapper.test.ts`, `src/server/shell-focus-entry.test.ts`, `src/server/shell-focus-views.test.ts` |
| [The record of changes](the-record-of-changes.md) | C1 to C9 | `contract/rules/changes.ts` for C2, C4, and what the `Model` shows of C1, C3, C5 and C7; `src/kernel/store.test.ts` for a transaction (C1, C3, C7), several Atoms (C5), a record that has forgotten (C6, C7) and the format (C9); `src/server/changes-read.test.ts` for C8, the load of the seed (C1) and who the server's writes are by (C3), with the tests of the requests that write each kind (`the-record-of-changes.md`, "Where it is tested") |
| [Failures](failures.md) | | |
| [Open](open-questions.md) | what is not decided | |

## Running them

```sh
bun run test                  # the rules, against everything that is there
bun run oracle:up             # the old Atom's database, in a container (see `how-do-i-ask-the-old-atom-what-it-did.md`)
ATOM_ORACLE_URL=... bun run test  # also against the old Atom
```

## Where the old Atom differs

Found by asking the old Atom about rules of kind new (`ATOM_ORACLE_ASK_NEW=1`):

| Rule | The old Atom |
| --- | --- |
| R3 | stores an atom whose doc has no name or no type |
| R10 | never changes `updated_at` |
| H11 | does not return: moving an atom under itself runs until the query is killed |
| H13 | lets two roots have the same name |
| P9 | leaves the grant list of a removed atom behind |
| P18 | asks of a system atom the permission as it is named: `atom.get` on a system atom is `atom.get` |
| P16, P17 | lets the urn of `rbac` be taken away (the rest of P17, the folders renamed, moved or removed as any atom, is known from reading `oracle/model.ts`); makes a grant list or a grant anywhere, and lets a grant list be renamed, either be moved, and an atom become one or stop being one by a change of type, as any atom |

Known from reading its schema and its API, not from asking: the `Model` over the old Atom
(`oracle/model.ts`) is where these would have to be, and it adds what the rule needs.

| Rule | The old Atom |
| --- | --- |
| R9, P8, R14 | answers `null` (HTTP 200) where something is missing, not allowed or in the wrong shape, and stores what JSON makes of a doc |
| R11 | lets two atoms carry the same urn |
| R12 | does not count the changes of an atom: the last writer wins, always |
| R13, H17, H19, P13 to P15 | has no limit on a name, a doc, the depth, the size of an answer, the grants of a list, the work of one answer or the size of a grant |
| H14 to H16, H18, P10, P11 | gives a list whole, however long, and in no order |
| P12 | takes any atom as a role or as a group, if a grant names it |
| P19 to P23 | answers one permission at a time, and has no question of a subtree as a user, of what governs an atom, or of the lists below one |
