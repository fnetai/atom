---
tags:
  - atom
  - contract
  - search
  - shell
  - index

summary: |
  Search made excellent, its first part (rules SR1 to SR17, built): names found
  without their accents (Latin, Greek, Cyrillic) unless the accents are typed; one's own atoms
  first within a tier; what atoms hold found by the fields their types say are text, in a word
  index written by the kernel itself, ordered by caller-safe local text ranking bands and newest
  first inside each band (never ranked by numbers taken from atoms one may not see); common
  English word forms found after exact text matches (`SR17`); a near tier,
  after everything else, that forgives one typo; answered with a short section-following passage,
  optional Markdown heading (with `heading_matched` on HTTP), and where it matched, which the box shows isolated and marked; one
  folder's matches first (`first_in`, including over MCP); place-scoped search for tokens and
  agents limited to places (`SR14`); strict filters (`under`, `type`, `updated_since`, `SR15`);
  caller-safe local text ranking and Markdown headings (`SR16`). Format 8 of the store. Bounded in
  rows, words, ranked docs/bytes, and requests a second per principal.

queries:
  # Questions
  - "How do I search what atoms hold?"
  - "Why does cafe find café?"
  - "Does search forgive a typo?"
  - "Why is this atom first in search?"
  - "Which fields of an atom are searched?"
  - "How does a type make its fields searchable?"
  - "Is content search built yet?"
  - "How do I search inside one folder?"
  - "How do I show a folder's matches first?"
  - "Why does first_in answer 404?"
  - "Why is a match in a large folder not found?"
  - "Can an agent limited to places search?"
  - "How do I filter search by folder, type, or updated time?"
  - "Why does under fail together with first_in?"

  # Noun/keyword phrases
  - "search: true"
  - "content search"
  - "full-text search"
  - "typo tolerance"
  - "accent-insensitive"
  - "snippet"
  - "first_in"
  - "inside_more"
  - "place-scoped search"
  - "under"
  - "updated_since"
  - "rules SR1 to SR17"
  - "format 8"

  # Imperative/task forms
  - "Make a field searchable"
  - "Search inside documents"

  # Symptoms
  - "search finds the name but not the text"
  - "a typo finds nothing"
---

# Search, made excellent: its first part

Atom finds atoms by their names (`the-shell-screens.md`, SC8 to SC13): folded, Turkish's i as one
letter, in four tiers, only what the one who asks may see, at a bounded cost. A person finding
what they keep needs more:
- a name typed without its accents;
- the words inside a note;
- a name typed with a slip;
- and, in a list, to see why each result is there.

This part adds those, keeping everything SC8 to SC13 promise. Search by meaning (embeddings, a
model run locally) is a later part of its own.

## What is decided, and why

| | Why |
| --- | --- |
| **Accents optional for names, one way only.** | A person types `ogrenci` for `öğrenci` and `cafe` for `café`, on a phone above all; one who types the accent means it. So a name search without an accent finds both, and one with an accent finds only what has it. Turkish's `ç`, `ğ`, `ö`, `ş`, `ü` count as accented letters here, as a Turk typing on a foreign keyboard expects; `ı` and `i` are already one (SC9). Only Latin, Greek and Cyrillic letters lose their marks: in Thai, Hebrew or Devanagari a mark is part of the word. Text (SR7) is found both ways, as its index keeps one form. |
| **No ranking by numbers taken from the whole store.** | BM25 weighs a word by how many atoms hold it, those one may not see among them: the order of one's own atoms would tell how many hidden atoms hold a word one picks (shown by the security role with a probe), and ranking every match before the first costs in proportion to all of them. So text is ranked strictly by caller-safe local bands from each visible atom's own text alone (`SR16`), with one's own directory first (`SR3`) and newest first inside each band. |
| **A typo is forgiven last, and only one.** | Forgiving costs ranking: a near match must never come before a true one, by name or by text. One edit, found exactly by keys with a letter left out (four-letter words included, a swap included), is better than two found by chance through shared trigrams. |
| **Types say what is text, and the kernel reads them.** | Atom does not know which field of a doc is prose and which an id; the type does (T1, `paths`). A path a type marks `search: true` is indexed, and nothing else: no id, no number, no secret is ever made searchable by accident. The kernel reads it itself, as SC12 made the name index independent of the server, so that no write, by whatever path, leaves old words in the index. |
| **Words for what atoms hold, trigrams for names.** | Names are short and found by what they hold (SC9). Text is long and found by its words: a word index (FTS5 `unicode61`, with a prefix index) is small; a prefix of three characters costs as a word, a longer one in proportion to the words that begin with it. |
| **Why it was found, said.** | A list that says "in the name" or shows the line it matched is one a person trusts; one that shows a file and not why is one they do not. |

## The rules (built)

| Rule | |
| --- | --- |
| SR1 | **Accents are optional for names where they are not typed.** Beside SC9's folding, the index keeps each name with its accents taken off: after SC9's folding (so `İ` and `ı` are first one `i`), each character whose Unicode script is Latin, Greek or Cyrillic is put in its decomposed form (NFD), its combining marks (General Category `Mn`) removed, and a combining mark that follows such a letter too, and composed again (Cyrillic `й` so becomes `и`, as `ё` becomes `е`: one way only, as SR1 is); characters of other scripts, and `ß`, `æ`, `ø` and other letters that are not a letter and a mark, are left as they are. Whether `q` holds an accented letter (one that this would change) is decided for the whole `q`: one that holds none is compared with names so taken off; one that holds one is compared with SC9's folding alone, as today. The tiers of SC9 hold in both; their three-character threshold is counted on the form compared. |
| SR2 | **A near tier forgives one typo, after everything else.** After SC9's four tiers and the atoms found by text (SR7), and only while at most `limit` atoms were answered (let be by SC10) and SC11's bound is not spent, an atom not already found by name or by text is found when either: (1) `q`, as SR1 compares it, is one word of four to 24 characters and a word of the atom's name (from a start of a word as SC9 says to the next space, `.`, `_` or `-`, or the end, of three to 25 characters) is within one edit of `q`; or (2) `q`, stripped by SR1 and split at the same word breaks, has two to eight words with at least one word of four to 24 characters, and distinct words of the atom's name match all of them 1-to-1 with **exactly one** edited word (strictly four to 24 code points, within one edit of a name word of three to 25 code points) and all remaining words exact (words of 1–3, 25, or more than 25 characters are exact-only, never edited; zero-edit out-of-order matches do not enter `near`). One edit is a letter added, left out, changed, or two side by side swapped. The existing `name_del` index finds them with zero new tables or format changes: for a single word, `q` and each of its deletions are looked up; for multi-word queries, a 25-character word is probed exact when present, else the two longest editable words (`4..24`) are probed exact (avoiding hot three-character keys), else the single editable word's deletion keys are probed. Every candidate is checked by Damerau-Levenshtein on the accent-stripped forms. They are answered the asker's own directory first (SR3), then as SC9 orders a tier. |
| SR3 | **One's own atoms first, within a tier.** Within each tier of SC9, among the atoms found by text, and in the near tier, the atoms in the asker's own directory (SC10) come before the others; then the order the tier says. Nothing else is ranked by who asks: no record of what one opened is kept for search. |
| SR4 | **A type says which of its fields are text.** A path of a type (T1) of kind `string` or `list`, without `ref`, may say `search: true`; `search` that is not true or false, or on a path of another kind or with `ref`, is `type.refused` (T10), and an atom's own `config.paths` may not say it (T10); Atom's own types (T11) mark none — with one exact closed 5-URN exception shared across SQLite and PostgreSQL (`FL9` in `the-files.md`, store format 12): `type/atom.file`, `type/atom.file.markdown`, `type/atom.file.text`, `type/atom.file.json`, and `type/atom.file.yaml` may mark `text` with `search: true` (and `atom.file.markdown` contributes an iterative bounded plain-text projection of string/string-list values in derived `doc.fields` in deterministic sorted own-key order before inherited `doc.text` — depth `<= 16`, nodes `<= 1,000`, shared with `SR8` `buildPassage` within the same 64 KiB cap), while no other `type/` type may mark `search: true` directly or inherit it via `extends`. What an atom holds at those paths, its type's first and then what it extends in the order of the chain (T2), each type's paths in their order, a string as it is and each string of a list on a line of its own, joined with a line between, its first 64 KiB of UTF-8 (cut at a character, never within one), is the atom's text. Nothing at or below a secret folder has text (W14), as it has no name in the index (SC12). |
| SR5 | **The store keeps a word index of the atoms' text, written by the kernel, whoever writes.** The kernel reads SR4's paths itself, from the type atoms under `types` and what they extend (T1, T2), as the store has them in the transaction, and keeps each atom's text, with accents taken off as SR1 takes them from any script it names, in an FTS5 table with the `unicode61` tokenizer, `remove_diacritics 0` (SR1 does it), `categories 'L* N* Co M*'` (a mark SR1 leaves is part of its word) and `prefix='3'`, contentless with `contentless_delete`, its rows mapped to atoms' ids: written in every transaction that makes an atom, changes its doc or its type, whoever calls it (a request, the server's own writes, the seed, a snapshot, a seed upgrade, a tool that opens the kernel); removed in the one that removes it; a write that leaves an atom no text removes what it had; taken out or put in with what is below a secret folder as SC12 says. A part of a transaction that is undone leaves nothing in it. A change of the `search` paths a type has, its own or by what it extends (T2), does not rewrite its atoms in its own transaction: each atom of it is indexed again when it is next written, and, once the change is committed, the Atom that made it sweeps the atoms of every type whose paths differ from those they were indexed for (the store keeps, per type, a fingerprint of its paths with those of what it extends, the one the swept text was read with, so that paths changed again while a sweep runs are swept again), at most a thousand atoms or 4 MiB of text to a transaction, their text read and folded before the transaction begins, at most 64 MiB of docs read for one transaction, other requests answered between transactions; in the transaction, an atom whose revision is not the one its text was read at, that is no longer there, or that is now at or below a secret folder, is passed over (what wrote it since indexed it, or took it out); the word table is built and swept in the order the atoms were changed, the oldest first, so that the last written stays the last changed; an Atom that starts finishes a sweep another left. Until an atom is swept, it is found by the text it had. The kernel takes a path's `search` only where SR4 allows it, `true` on a `string` or `list` path without `ref`, of a type whose urn is not of `type/` (or one of the exact closed 5-URN allowlist `type/atom.file`, `type/atom.file.markdown`, `type/atom.file.text`, `type/atom.file.json`, `type/atom.file.yaml` of `FL9`, store format 12 across SQLite and PostgreSQL, with zero `extends` leakage to other `type/` types); any other, as a store of format 7 or a snapshot may hold, is passed over. |
| SR6 | **`POST /api/v1/search` finds by name and by text.** Its body gains `in`: `"names"`, `"text"` or `"all"` (when not said, `"all"`); anything else is `400 input.invalid`. With `"all"`, the atoms found by name in SC9's four tiers (SR1, SR3) come first, then those found by their text and not by name (SR7, then SR17 English word forms), then SR2's near tier. Each atom in the answer gains `found`: `"name"`, `"text"` or `"near"`; `matched`: the ranges that matched, of `name` where `found` is `"name"` or `"near"` and of `passage` where it is `"text"`, each `[start, end)` in UTF-16 code units of that string as answered, mapped from the folded form back to the characters it came from (a range covers whole code points and the combining marks after them; for the near tier, the word or name within the edit, and for multi-word near matches, all exact matched words and the edited word); and, for `"text"`, `passage` (SR8). Everything else of SC8, SC10 and SC11 holds: who may ask, what is answered, `more`, and the bound, which name and text share. |
| SR7 | **Text is found by its words, and ordered by local bands.** `q`, with its accents taken off as SR1 takes them whether or not it holds one, is split into words as the word table's tokenizer splits it, at most eight (more is `400 input.invalid`). Each word is given to the index as a string, its quotes doubled, so that nothing of `q` is an operator; the last one, of three characters or more, as the start of a word too. An atom is found whose text holds every word; a word of one or two characters is matched only as a whole word. Rows are read in the order the word table was last written, the most recent first (a change of an atom's text writes it under a new row), within SR11's bounds. Visible filter-passing rows are ordered as SR16 says. No number taken from other atoms' text (how many hold a word, how long texts are) orders what is answered. Where more atoms match than were answered or a bound stopped the scan, `more` is true. |
| SR8 | **A passage says where the text matched.** For an atom found by its text, from the doc read for the answer (reusing docs already read by SR16, never read twice), Atom answers `passage`: at most 160 code points, `…` counted, cut at words, with `…` where it is cut, `matched` (SR6) within it, and optional `heading` (Markdown only, capped at 160 code points, framed around late matched words with `…` when longer, `SR16`). When `heading` is returned, `passage` starts strictly in that section's text after the heading line (never repeating it or backing past the enclosing heading): if the section has no text before the next heading, `passage` is `""` with `matched: []`; if all query words appear in the heading, `passage` is the section's first words with any matches marked; if words span the heading and section body, `passage` anchors on the remaining query words in the section body (preserving exact last-word prefix semantics). On `POST /api/v1/search`, optional `heading_matched` (present only beside `heading`) carries the UTF-16 `[start, end)` matched ranges into `heading`; on MCP `atom_search`, `heading_matched` is omitted because `MC9` `mcpShown` sanitization and 255-byte compact truncation alter UTF-16 lengths. Where today's text no longer holds every word (an atom not yet swept, SR5), `passage` is its first 160 code points, `matched` is empty, and both `heading` and `heading_matched` are omitted. |
| SR9 | **The box says why, and marks it, isolated.** In the box (SC7), an atom found by name or near shows its name with the matched ranges marked, and one found by text shows, under its way, an optional Markdown heading (single line, truncated with an ellipsis, `Marked` with `heading_matched` cut before `MK13` `plainShown` and isolated inside `<bdi dir="auto">`, in `--text-small`, `font-weight: 500`, and `--soft`, read aloud as `"in section <heading>"` or `"in section <heading>. "` when a passage follows) above the passage with its ranges marked, in `--text-small` and `--soft`. When `passage` is empty (`""`, a heading section with no body), `.find-passage` is omitted so no empty line renders. Rows without a `heading` render unchanged. Name, heading and passage are someone's text: each is cut at the ranges the server sent first, each piece then shown as MK13 shows a name (its control and direction characters as signs, never acted on), the whole isolated (`<bdi dir="auto">`), and a mark of Find (`Mark`, in `src/shell/views/find.tsx` and `find.css`, with `--mark` / `--on-mark` in both unchosen and `--selected-row` chosen rows, its contrast checked in light and dark, UX4) around each matched piece; nothing of them is ever markup. Atoms found by text and near come after those found by name, under no heading of their own. A reader of the screen hears "in the name", "in the text" or "near" with each. No passage, heading or range is kept anywhere (SC7). |
| SR10 | **Format 8 of the store.** SR1's keys, SR2's deletion keys, the word table, its row map to atoms' ids, and the per-type fingerprints (SR5) are format 8: a store of format 7 is brought to it at start, with its copy (ST5, ST6), the name index built again with SR1's and SR2's keys and the word table from every atom's text, holding the store while it is built, as SC13 says; measured on 10,000 atoms (5,000 accented names and 5,000 text notes, Bun 1.4.5 on macOS): rebuilt in ~504 ms, vacuumed total 18.1 MiB vs 6.8 MiB core (~2.66×), with 11.3 MiB in search indexes (`name_del` 5.7 MiB, `name_key` 2.8 MiB, `name_text` and row map 2.0 MiB, `atom_text` and row map 0.8 MiB); past ST11's five seconds, other Atoms fail `store.busy` while it runs. An Atom of format 7 that has the store open stops (ST12). The folding's fingerprint (SC12) covers SR1's too: a change of either builds the name index and the word table anew. |
| SR11 | **What search costs stays bounded.** A person's places are the roots they may read, their own directory, and everything below these (excluding secret folders) (or, for a place-scoped caller, its live places per SR14). Up to 20,000 atoms (`PLACES_MOST`) the places are read directly, and the answer is complete unless 2,000 closed answers (`LIST_LOOK_AT_MOST`, where a closed folder counts once) or 5,000 visible rows failing a `type` or `updated_since` filter (`FILTERED_OUT_MOST`) are met. Over that, or without `first_in`'s folder in a store with more than 2,000 roots, only the indexes are read, until a bound chosen for the user, where it looks (`in`), and the words (in their order, folded with accents kept), the same each time while Atom runs, near nine tenths of `MATCHES_MOST` (middle 45,000, scale 400, clipped to 40,000 to 50,000) or of `ROOTS_MATCHES_MOST` with more than 2,000 roots (middle 9,000, scale 80, clipped to 8,000 to 10,000), derived from a random in-memory process key with HMAC-SHA-256 as a two-sided exponential draw (independent of `limit` and `first_in`), where one name can be several index rows, 1,000 visible matches that pass any `type` or `updated_since` filter (`FIND_READS`), 5,000 visible rows that fail `type` or `updated_since` (`FILTERED_OUT_MOST`), or 2,000 closed permission answers (`LIST_LOOK_AT_MOST`); then `more` is true. Over 20,000 atoms, where the asker may see at most 1,000 atoms in all, and the look meets fewer than 2,000 it may not see, they are looked at one by one and the name index is not read. Search computes `matched` only for the atoms answered. For text ranking (`SR16`), a search reads at most `RANK_DOCS_MOST` (100) visible filter-passing text candidates and `RANK_BYTES_MOST` (2 MiB) total serialized `atom.doc` UTF-8 bytes, stopping at the first candidate that would exceed the remaining byte cap, and reuses those loaded docs for `passage` and `heading` so nothing is read twice. A search with `first_in` (SR13) shares one `RANK_DOCS_MOST` / `RANK_BYTES_MOST` budget across both parts (never doubled); its other bounds are in "What `first_in` costs" below. `q` gives at most eight words to the word table. A principal makes at most ten searches a second in one Atom (counted by each Atom of a store on its own): a person's sessions and personal tokens share that count, and each agent has its own count apart from its owner (bounded in aggregate by `AG17`'s 120/min per agent and 240/min per owner's agents). A search with `first_in` counts as one; past that, `429 search.too_many`, with `Retry-After` and `wait` in seconds, as `sign_in.too_many` says them. The shell waits 120 ms after a key and has one search on its way at a time (SC7), so one person typing stays under it. |
| SR12 | **No new way to learn what one may not see, and what remains said.** What SC10 says of names holds of text, near matches, headings and passages: an atom is answered only where the asker may get it and every atom above it, before it is counted, and SC10's built-in ID-named atom types (`#261`) are never matched or answered; a doc is read for ranking, heading or passage only for a visible atom; nothing at or below a secret folder has text or deletion keys; no order is taken from atoms the asker may not see (SR7, SR16). A search reads a bounded number of index rows; where it stops there, `more` is true. `more`, and which of one's own matches are answered, can come from what lies elsewhere in the store, as time can: one who keeps tens of thousands of matching atoms of their own can learn whether an atom they may not see holds a word. Over 20,000 atoms, the time of a search can tell that a hidden atom holds a word in its name or its text. As `permissions.md` says of listing, the time a search takes grows with the atoms it reads that the asker may not see, up to SC11's bound: one who may see nothing can learn, by timing many searches, about how many atoms hold a word or a name (SR11's rate makes it slower to learn). What `first_in` can tell besides is in "What `first_in` can tell" below. On all search roads, `type` and `updated_since` are applied after visibility checks, so closed atoms count toward `LIST_LOOK_AT_MOST` before filtering, visible rows that fail the filter stop at `FILTERED_OUT_MOST` (5,000, setting `more: true`), and filters add no new signal about hidden atoms' types or timestamps. Within `PLACES_MOST` with `SR16` ranking active, adding or removing a hidden atom changes neither result order, nor `heading`, nor `passage`, nor `more`. Beyond those signals, hidden atoms are neither answered nor reflected in the order of results. |
| SR13 | **`first_in` puts one folder's matches first.** `POST /api/v1/search` and MCP's `atom_search` (MC5) take `first_in`, the id of any atom the asker may get. The answer is `{ atoms, inside, inside_more, more }` (in `untrusted_data` on MCP, with `inside`, `inside_more` and `more` in `trusted`): first the matches strictly below that atom, then all others, the atom itself among them. Each part has its own `limit` and SC9's and SR16's order (sharing one `rankBudget` across both parts). `inside` is how many of `atoms` are in the first part. `inside_more` and `more` say that there may be more in the first and in the second part. A match below the folder is never in the second part, even one past `limit`. Both parts are read in one snapshot. Where the asker may see at most 1,000 atoms below the folder, and the look meets fewer than 2,000 it may not see, every match there is considered, however many there are outside. In a larger folder each part follows SR11's bounds within its places (`PLACES_MOST` 20,000 read directly; over that, at most `MATCHES_MOST` 50,000 or `ROOTS_MATCHES_MOST` 10,000 on the index road, `FIND_READS` 1,000 visible matches, and `LIST_LOOK_AT_MOST` 2,000 closed answers), keeping hits found and setting `inside_more` or `more` when stopped. A `first_in` that is missing, may not be got (it or an atom above it, from the asker's own directory down where it lies there, or from the caller's highest readable place down for a place-scoped caller per SR14), is secret or governs a secret folder, or is `settings/sign-in` for an agent (or any `/mcp` caller), is one `404 atom.not_found`, before any index is read. One that is not a string, is empty or holds a control character is `400 input.invalid` (or `-32602` on MCP). Who may search is as SC8 and SR14 say. Without `first_in` the answer stays `{ atoms, more }`. `Model.findAs` does not take `first_in` or `places`. |
| SR14 | **Place-scoped search.** A personal token or agent limited to places (`scope.atoms !== null`) naming `atom.get` may search via `POST /api/v1/search` and MCP `atom_search`; app frame tokens (`SH10`, `SH18`) remain refused `403 permission.denied`. Places are resolved live at every call (`placesOf`: maximal readable places, collapsing overlapping places so no atom appears twice, obeying `AG2` owner permissions at call time, `W14` secret folders, and `AG3`/`MC8` `settings/sign-in` bans; `exact: true` tokens match only those exact atoms, never descendants). When no live place remains, search answers `{ atoms: [], more: false }` (and `404 atom.not_found` for any `first_in`). Visibility checks and returned `path` and `names` begin at the caller's highest readable place along each path (or `[id]` and `[name]` for a place itself or `exact: true`); nothing above the caller's places is read or returned. With `first_in`, the target must lie at or below a live place (and be one of them for `exact: true`); an ancestor of an allowed place, an atom outside the places, or an unreadable atom inside them all return one `404 atom.not_found` before any index is read; a place itself is allowed (for `exact: true`, `inside: 0`, `inside_more: false` and the second part searches only the exact places). `SR11`'s bounds (`PLACES_MOST`, `FIND_READS`, `MATCHES_MOST`, `LIST_LOOK_AT_MOST`) hold for all places of a call together (not per place). Within `PLACES_MOST` (and Fast Path A), matches outside the caller's places change neither results, order, `more`, `inside_more`, the 404, nor what `SR11`'s bounds count; over `PLACES_MOST`, the index road follows `SR11` and `SR12` while still counting `FIND_READS` and `LIST_LOOK_AT_MOST` strictly within the caller's places. |
| SR15 | **Strict filters: `under`, `type`, and `updated_since`.** `POST /api/v1/search` and MCP `atom_search` accept optional `under`, `type`, and `updated_since`, combined with `AND`. `under` is the id of an atom the asker may get and narrows search strictly to its descendants (never the atom itself); it may not be combined with `first_in` (`400 input.invalid` or `-32602` on MCP), uses the same validation and non-oracle `404 atom.not_found` check as `first_in` before any index read or word-limit check, and returns `{ atoms: [], more: false }` when an `exact: true` place-scoped caller passes one of its own readable places. A folder with more than 1,000 visible descendants uses the direct places road up to `PLACES_MOST` (20,000), and only over `PLACES_MOST` moves to the index road. `type` matches `atom.type` by exact binary equality (one string at a time, no subtypes); it must be a non-empty well-formed string up to `NAME_LIMIT` UTF-8 bytes with no control characters (`400 input.invalid` or `-32602` on MCP). Unknown types, hidden types, and built-in ID-named types (`SC10`, such as `atom.rbac`) all return the exact same empty `{ atoms: [], more: false }`. `updated_since` is an inclusive lower bound (`>=`) on `atom.updated_at`: a strict calendar-validated ISO-8601 timestamp with `Z` or `±HH:MM` offset and 0–3 fractional digits (impossible dates like `2026-02-30` are refused `400 input.invalid` or `-32602` on MCP, never rolled over), offset hours `00`..`23` and minutes `00`..`59`, UTC year `0000`..`9999`, normalized to UTC `YYYY-MM-DDTHH:mm:ss.sssZ` so lexicographical comparison agrees to the millisecond across SQLite and PostgreSQL. Filters apply before `limit` (never crowding out matching atoms, stopping with `more: true` after `FILTERED_OUT_MOST` 5,000 visible rows fail the filter), work with `SR14` place-scoped callers, and `type` and `updated_since` apply to both parts when combined with `first_in`. |
| SR16 | **Caller-safe local text ranking and Markdown headings.** Within the text tier, after visibility and `SR15` filters, Atom reads up to `RANK_DOCS_MOST` (100) visible text candidates (or `SR11`'s bounds, whichever comes first), capped at `RANK_BYTES_MOST` (2 MiB) total serialized `atom.doc` UTF-8 bytes. Reading stops at the first candidate whose `atom.doc` byte length would exceed the remaining byte budget (the same rule on SQLite and PostgreSQL). Scored candidates are placed into named bands from their own text alone (zero store-wide weights or cross-atom counts), comparing words with the same `SR1`/`SR7` rules as the text index (accent-stripped folding, last word of three or more code points as a prefix, whole word otherwise): **(0)** all query words as a consecutive phrase in one Markdown heading; **(1)** all query words in one Markdown heading; **(2)** all query words as a consecutive phrase in text; **(3)** all query words within a 10-word window; **(4)** all query words somewhere in text; and **(5)** stale/unswept (an atom matched by the text index before a sweep completes whose current text no longer holds every query word — still kept in the answer after bands 0–4, never dropped). Scored candidates are ordered by the single rule: own directory first (`SR3`), then band ascending, then `updated_at DESC`, then `id ASC`. Visible text candidates beyond the 100-doc or 2 MiB budget follow after the scored ones in `SR3` + `updated_at DESC`, `id ASC` order. `first_in` shares **one** 100-doc / 2 MiB budget across both parts (never doubled). Headings are parsed **only** for `atom.file.markdown` (only ATX `#`..`######` lines count — underlined Setext headings with `====` or `----` do not — inside the `doc.text` slice within `SR4`'s 64 KiB cap; never from `doc.fields`, plain text, JSON, YAML, or generic note types), skipping top-of-file YAML front matter (`---`..`---`/`...`) and CommonMark fenced code blocks (```` ``` ```` and `~~~`). Optional `heading` (capped at 160 code points, framed around late matched words with `…` when longer; additionally capped at 255 UTF-8 bytes in MCP's single-item compact fallback) and HTTP-only `heading_matched` (UTF-16 ranges into `heading`, omitted on MCP) come from the same already-read `doc` as `passage`, which omits the heading line whenever `heading` is returned (`SR8`). On MCP `atom_search`, `heading` lives strictly inside `untrusted_data.atoms` neutralized with single-line `mcpShown` (same control, BiDi, `U+FEFF`, and Unicode-Tag handling as names). |
| SR17 | **English word forms match after exact text.** When you search document text for a plain English word, Atom also matches its common regular forms—for example, `"deploying"` also finds `"deploy"`, `"deployed"`, `"deployment"`, and `"deployments"`. It does not match irregular forms such as `"ran"` for `"running"`, and it leaves non-ASCII/accented words, words under four letters, and code identifiers (`camelCase`, `snake_case`, `SCREAMING_SNAKE`) unchanged (plain ASCII non-English words do not gain foreign inflections). Exact text matches (`SR7`) always come before word-form matches, and word-form matches come before near typos (`SR2`), still reported as `found: "text"` and ordered inside their tier by `SR16`'s local bands `0–4` (plus stale `5`), sharing the same `RANK_DOCS_MOST` / `RANK_BYTES_MOST` budget (word-form matches may use at most half of what is left of it, documents and bytes rounded down). `matched` and HTTP-only `heading_matched` highlight the full written word found in the document (preserving last-word prefix only on the typed word itself). Runs strictly at query time against the existing raw word index (`atom_text`) using up to 24 whole-word forms per eligible word (built from the typed word's plain inflections first, including British/American `-l`, then stem bases and derivations, checked by Porter2 with exact 4-form `-ence`/`-ance` inflection pairing), with no new tables or store format changes. |

### What `first_in` costs

| Step | At most |
| --- | --- |
| First part or second part, up to 20,000 atoms (`PLACES_MOST`) | those places read directly (on PostgreSQL via `LATERAL` lookups on `name_text` and `atom_text`), scored in JS, with `LIST_LOOK_AT_MOST` 2,000 closed answers (a closed folder counted once) |
| Look below the folder, over 20,000 atoms (`scanPlacesAs`), leaving out closed and secret parts | 1,001 atoms the asker may see (1,002 when the own directory is in the folder) and 2,000 it may not, 10,000 grants to groups (P14) |
| First part, small folder, over 20,000 atoms (the look ended, with 1,000 atoms or fewer) | those atoms read once more by id, then their text looked up in the word table |
| First part or second part, over 20,000 atoms | 1,000 visible atoms (`FIND_READS`) or at most 50,000 index matches (`MATCHES_MOST`; at most 10,000 with over 2,000 roots, `ROOTS_MATCHES_MOST`) |
| Permission asked for the matches of both parts | 2,000 closed answers per part (`LIST_LOOK_AT_MOST`, a closed folder counted once) |
| Docs parsed for ranking, headings and passages | 100 visible text candidates and 2 MiB of `atom.doc` UTF-8 bytes shared across both parts (`RANK_DOCS_MOST`, `RANK_BYTES_MOST`, `SR16`) |

On SQLite, the places' text row numbers are read first, then the word table's list for a word is walked once. Both roads share their tiers and order (`src/kernel/search-rank.ts`). Measured on 20,000 places with 6,000 other rows (Bun 1.5.0, macOS, median of 5 runs; columns: *others* = word held only by other users, *own* = word held by the asker, *missing* = word held nowhere, *near* = one-edit typo): 20-character names SQLite `others 17.9 ms`, `own 50.7 ms`, `missing 15.4 ms`, `near 56.5 ms`, PostgreSQL 17 `others 43.1 ms`, `own 63.1 ms`, `missing 40.2 ms`, `near 72.9 ms`; 220-character accented names SQLite `others 102.0 ms`, `own 178.5 ms`, `missing 95.3 ms`, `near 211.6 ms`, PostgreSQL 17 `others 65.6 ms`, `own 128.3 ms`, `missing 59.6 ms`, `near 160.7 ms` (20-trial paired `others` vs `missing`: `59.0 ms` vs `59.0 ms`, `-0.1%`).

### What `first_in` can tell

The road is chosen by how many atoms lie in the asker's places, and by whether the store has more than 2,000 roots. Time tells roughly how large a folder is, as listing does.

## What it is not

| | |
| --- | --- |
| Store-wide relevance ranking (BM25) | BM25 and its kin weigh by the whole store; `SR16` uses caller-safe local bands from each visible atom's own text alone. |
| Search by meaning | Embeddings from a model run on the Atom, a vector index, and the fusion of both lists: a later part, as a provider of search beside the built-in index, with permissions still asked inside Atom (SR12). |
| Two typos | One edit, found exactly (SR2). Two would be found by chance, or cost much more. |
| Body-text typos (`text_del`) | Not in this part: forgiving typos inside document body text would add a large derived deletion index per atom; SR2 covers single-word and multi-word name typos on the existing `name_del` keys. |
| Words of Thai, Chinese or Japanese | `unicode61` does not cut a run of these into words: `東京` finds a text that begins a run with it, not one inside. A segmenter is a later part. |
| The bytes of files | What an archive or an upload holds is not text of an atom. An app that wants its files found writes their text into a `search` path of its atom. |
| A record of what one opened | SR3 ranks by one's own directory alone. Ranking by what a person opens needs a record of it, kept for them alone; that is a design of its own, with the security role. |
| Search in another person's Atom | Step 8. |
| Several types at once | `type` takes one exact type string (`SR15`). |
| Subtypes | `type` matches `atom.type` exactly without walking `extends` (`SR15`). |
| Filtering without `q` | Search requires `q` (1 to 100 characters); listing by filter alone is not part of `SR15`. |

## What other rules gain

| | What it says |
| --- | --- |
| SC8, W1 (`the-api.md`) | the body gains `in`, `first_in`, `under`, `type`, and `updated_since` (SR6, SR13, SR15); each atom gains `found`, `matched`, `passage`, optional `heading`, and HTTP-only `heading_matched` (SR6, SR8, SR16); `429 search.too_many` past ten a second per principal (SR11); more than eight words of text `400 input.invalid` (SR7), with `in` `"names"` too; personal tokens and agents limited to places search within those places (SR14) |
| `failures.md`, `ErrorCode` (`contract/model.ts`) | `search.too_many` (SR11) |
| SC9 | the folding gains SR1's keys; a near tier after the text (SR2); within a tier, one's own first (SR3) |
| SC10 | holds of text, near matches, headings and passages (SR12) |
| SC11 | the bound covers names, text and deletion keys together (SR11) |
| SC12, SC13 | the index holds SR1's and SR2's keys and the word table (SR5); format 8 (SR10); `Model.findAs(user_id, permission, text, limit?, from?, within?)` (`contract/model.ts`) and the kernel's `findAs(user_id, permission, text, limit?, also?, from?, within?, place?, filters?)` answer SC9 to SC11, SR1 to SR3, SR7, SR11, SR13, SR14, SR15, SR16 and SR17, each atom with `found` and `matched`, the old Atom still answering nothing; `place` and `filters` (including internal `rankBudget`) are the kernel's alone, never `Model`'s (SR13 to SR16); `passage`, optional `heading`, and HTTP-only `heading_matched` are the server's (SR8, SR16) |
| SC7 (`the-shell-screens.md`) | the box marks why, isolated (SR9) |
| T1, T2, T10 (`the-types.md`) | a path may say `search`, a boolean, only on a string or a list without `ref`; not in an atom's own `config.paths` (SR4) |
| ST2, ST3 (`the-store-and-its-upgrades.md`) | format 8; the word table is derived, and a format |

## Where it is tested

- **`src/kernel/fold.test.ts`, SR1:**
  - `cafe` and `café` folded alike, `café` keeping its accent;
  - `öğrenci` found by `ogrenci`, and `ogrenci` not by `öğrenci`;
  - `ß` and `ø` left as they are;
  - Thai `กิน` and Hebrew with niqqud left as they are;
  - the decision per whole `q`: `café ogrenci` not finding `café öğrenci`.
- **`src/kernel/find.test.ts`, SR2 and SR3:**
  - one edit at four letters, with each kind of edit (`noet` and `notte` finding `note`, `caat` finding `cat`, a swap counted as one);
  - multi-word 1-edit name typos across both places and index roads (SQLite and PostgreSQL parity in `search-places-tests.ts`): 2- and 3-word queries with exact + 1-edit `matched` UTF-16 ranges, len-2 + editable, len-3 + editable + exact, len-25 exact + editable, accented query, and strict rejection of 2 edits, 0-edit out-of-order exact words, len-3 typos, duplicate query word against single name word, and `in: "text"`;
  - a word of a name found near;
  - nothing for three letters, or two edits;
  - the near tier after the text, and read only while at most `limit` were answered (a hidden match not keeping it from being read);
  - one's own directory first in each tier.
- **`src/kernel/text.test.ts`, SR4 and SR5:**
  - a type's `search` paths, and its parent's, in order;
  - a non-string path and `ref` refused (`type.refused`), and `search` in an atom's own `config.paths` refused;
  - 64 KiB cut at a character;
  - written, changed and removed with the atom, by a request, by the server's own writes and by a snapshot;
  - nothing below a secret folder;
  - an undone part of a transaction leaving nothing;
  - a type's paths changed, and its atoms and those of a type extending it indexed at their next write and swept after the change, more than a thousand in several transactions, with another Atom writing between them; an atom changed, removed or put below a secret folder between the sweep's read and its write passed over, its new text kept; a `search` on a `ref` path in a store of format 7 passed over;
  - Devanagari and Thai words kept whole.
- **`src/kernel/text.test.ts`, SR7:**
  - every word needed, one of two not finding;
  - the last word as a prefix;
  - one- and two-character words whole;
  - quotes and FTS operators in `q` matched as words;
  - more than eight words refused;
  - the last written first (tie-break within the same band);
  - the order of what is answered the same whatever hidden atoms hold.
- **`src/kernel/search-places-tests.ts` (run in both `src/kernel/find.test.ts` and `src/kernel/postgres.test.ts`), SR11, SR12, SR13, CL4:**
  - SR11 constants hold their documented values;
  - a search's answer and work depend only on what lies in the asker's places (1 and 6,000 other rows produce identical answers and statement/row work counts);
  - own hit stays found inside the places road alongside other rows;
  - index road and places road agree on a seeded random store past `FIND_READS`, including a secret folder below a readable root;
  - exact `PLACES_MOST` boundary switches from the places road to the bounded index road;
  - one closed folder with 3,000 matching descendants costs one closed answer on both roads;
  - more than 1,000 visible matches in few places return the best matches first;
  - own hit in a home below a closed root stays found at 1,999, 2,000, and 2,001 closed roots, and `rootsMatchesMost` bounds searches past 2,000 roots;
  - index road stops at 2,000 closed permission answers and keeps earlier hits with `more: true`;
  - text rows read whatever others hold (0 vs 1 hidden row);
  - `placesMost: 0` index road runs equal statements for 0 and 1 hidden atom (by name and by text);
  - the derived index-row budget (HMAC Laplace near nine tenths of the cap for user, `in`, and ordered folded words with accents kept, fixed across `limit` and `first_in`, tested directly over 2,000 users and through `findAs`);
  - a home below a closed folder stays found on every road (with and without `first_in`, and past 2,000 roots);
  - the near pieces catch every one-edit name (random parity check across both roads);
  - the index road stops at 1,000 visible matches;
  - a home inside a closed folder skips the rest of that closed folder beside 5,000 closed matches (on PostgreSQL);
  - SQLite `EXPLAIN QUERY PLAN` (exported `sqliteSearchSql` refusing `/\bSCAN (atom|a)\b/`) and PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` (shared `pgSearchSql` and `buildPgPlacesQuerySql` at real budgets and budget 100 with 500 tops after `VACUUM ANALYZE`, refusing `Seq Scan` on `atom`, `name_key`, `name_text`, `name_del`, and `atom_text`).
- **`src/kernel/postgres.test.ts` only, CL4:**
  - closed leaves do not fill PostgreSQL's skip list.
- **`src/kernel/find.test.ts` and `src/kernel/postgres.test.ts`, SR13, SR14 and SR15:**
  - seeded equivalence proof: `{ under }` small-folder road equals unscoped `findAs` filtered to the folder in the exact same order (accents, Turkish i, emoji, 1–2 chars, long names, equal names, name/text/near, `from: own`);
  - exactly 1,000 and 1,001 visible descendants under the folder (hidden atoms below a closed folder do not change the answer), plus boundary tests at 1,999 and 2,000 closed siblings, and 20 and 21 closed folders;
  - `{ outside }` excludes everything strictly under `first_in` (keeping `first_in` itself);
  - match in a hidden part of `first_in` appears in neither part;
  - pinned `EXPLAIN QUERY PLAN` (SQLite) and `EXPLAIN (FORMAT JSON)` (PostgreSQL) for the subtree probe, single-pass text lookup, and multi-place index-road `tierPage` spans (10 and 500 spans on PostgreSQL);
  - `{ places }` multi-place search: disjoint places, overlapping dedup, `exact: true` (including ancestor + descendant both listed), `{ places, under/outside }`, empty `places: []` still validating `q`, shared `placesMost` bound across all places together, `> 2,000` roots staying on the direct places road (SQLite), place inside a closed parent, outside-match invariance within `PLACES_MOST`, and index-road hits across multiple nested places;
  - `SR15` filters and `SR12` before-filter counting: `parseStrictIsoTimestamp` calendar/offset/fraction/bounds validation (SQLite), `type` rejections, exact `type`, `ID_NAMED_TYPES` returning empty, exact millisecond `updatedSince` boundary, zero `limit` crowding across direct, Fast Path A, and `> 1,000`-atom index roads (name, text, and near tiers on SQLite), `LIST_LOOK_AT_MOST` counting closed atoms before filtering (including slice-border parity on PostgreSQL's adaptive filtered visibility slice `64, 128, 256, 512`), `FILTERED_OUT_MOST` boundaries on direct and index roads (`more: true` with an early match preserved, and `more: false` with all matches when the cap exceeds failing rows), `{ under, places }`, and `{ under, places, exact: true }`;
  - `SR16` local text ranking and Markdown headings: 5-band order overriding recency, `SR3` own-directory + weak band beating elsewhere + phrase in heading, `rankDocsMost` cap (scored prefix + unscored tail in recency order), `rankBytesMost` stopping at first oversized candidate, shared `rankBudget` across `first_in`, and hidden-atom invariance of order and `more` within `PLACES_MOST`.
- **`src/kernel/text.test.ts`, SR16:**
  - ATX heading parsing (`#`–`######`, 0–3 leading spaces, trailing `#`, tabs), skipping YAML front matter (`---`..`---`, `---`..`...`, optional BOM) and CommonMark fenced code blocks (```` ``` ```` and `~~~`);
  - `scoreTextDoc` across all 5 bands (`0`–`4`) plus stale band `5`, 1-word/prefix queries, ignoring `doc.fields`/fences/front matter/non-Markdown `#` lines;
  - `buildPassage` section-following anchor omitting the heading line from `passage`, empty-body sections (`passage: ""`, `matched: []`), heading-only matches using the section's first words, Band 4 splits across heading and body preserving original last-word prefix semantics, combining/BiDi/emoji UTF-16 `heading_matched`, non-Markdown/preamble/stale omitting both `heading` and `heading_matched`, and >160-code-point heading framing around late matches with `…`.
- **`src/kernel/english.test.ts`, `src/kernel/text.test.ts`, `src/kernel/find.test.ts`, `src/kernel/search-places-tests.ts`, `src/kernel/postgres.test.ts`, and `src/server/search.test.ts`, SR17:**
  - pure-TS Porter2 agreement on regular inflections and derivations, eligibility filtering (plain ASCII 4–64 letters; identifiers, short words, and non-ASCII rejected), plain-suffix-first cap of 24, irregular verbs excluded, and last-word prefix preserved only on the typed exact word;
  - `scoreTextDoc` 5-band ranking and `buildPassage` exact-first preference and full written-word `matched`/`heading_matched` spans (including mixed exact + form queries and stale docs);
  - exact text beats heading form hits, noisy `"running"` rejects newer `"runtime runner runbook"` decoys and `"ran"`, non-ASCII/accented words, ASCII non-English inflections, and code identifiers do not cross-expand, and `in: "names"` stays untouched across both direct and index roads (SQLite and PostgreSQL parity);
  - PostgreSQL `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` confirms `SR17` queries use `atom_text_ix_tsv` on the index road and avoid sequential scans on the places road (`tsFormsQuery`);
  - HTTP `POST /api/v1/search` returns `found: "text"` with full real written-word `matched` and `heading_matched` on English form matches.
- **`src/server/search.test.ts` and `src/server/mcp.test.ts`, SR6, SR8, SR11, SR12, SR13, SR14, SR15 and SR16:**
  - `SR16` HTTP & MCP: `heading` + `heading_matched` returned only for Markdown text matches under a heading (with heading-free `passage`, empty-body section `passage: ""`, and both omitted on HTTP for name, non-Markdown, and preamble hits; `near` shares the non-text branch and `stale` is asserted in `text.test.ts`), shared `rankBudget` across `first_in` (`withSearchBounds`), MCP `heading` inside `untrusted_data` neutralized via single-line `mcpShown` (controls, `\t`, BiDi `\u202e`, `U+FEFF`, Unicode Tags `\u{E0001}`) with `heading_matched` omitted, and compact truncation preserving sanitized `heading` without `heading_matched`;
  - `SR15` strict filters: `under` strictly below target, `under` + `first_in` refused (`400` / `-32602`), `under` non-oracle `404` before word-limit check (missing, unreadable, outside-place on HTTP; missing, unreadable, `settings/sign-in` on MCP), `exact: true` self `under` returning empty, unknown/truly hidden/`atom.rbac` `type` parity, `type` > `NAME_LIMIT` (`400` / `-32602`), `2026-02-30` refused (`400` / `-32602`), tight timezone-offset millisecond boundary, and `first_in` combined with `type`/`updated_since`;
  - `first_in` ordering, `inside`, `inside_more`, `more`, `first_in` itself in the second part, independent `limit`, unchanged response without `first_in` (HTTP and MCP `atom_search`);
  - missing, unreadable (self and ancestor), secret, governed-secret, outside-place, ancestor-of-place, and agent (or `/mcp`) `settings/sign-in` refusals are one `404` before any index is read;
  - place-scoped personal tokens and agents succeed with `path`/`names` clipped to the highest readable place, live `AG2` revocation removes a place at once, overlapping places deduplicate, `scope.atoms: []` returns empty, `exact: true` matches exact atoms only, and app frame tokens (`SH10`/`SH18`) stay refused `403`;
  - per-principal `SR11` rate limit: an agent hitting 10/s gets `429 search.too_many` while its owner's search in the same second still succeeds (across HTTP `POST /api/v1/search`, MCP `atom_search`, and MCP `grep`);
  - `MC9` 64 KiB truncation with `first_in` preserves `inside <= atoms.length` and updates `inside_more`/`more`;
  - `> 1,000` matches outside + 1 inside found (name and text);
  - 1,000 and 1,001 descendants (including hidden atoms) and hidden subfolder match in neither part;
  - 11th `first_in` search in a second returns `429 search.too_many`; readable non-folder yields `inside: 0, inside_more: false`; malformed `first_in` returns `400 input.invalid`;
  - `in` and its refusals;
  - `found`, `matched` in UTF-16 over a decomposed name and an emoji, and `passage`;
  - the passage's bounds and cuts, and a stale one;
  - a hidden atom's text never answered or counted, nor its passage read;
  - built-in ID-named atom types (SC10, `#261`) never answered to an administrator;
  - the bound shared;
  - the eleventh search in a second by one user, across two sessions and a token, `429 search.too_many` with `Retry-After`.
- **`src/server/shell-find.test.ts`, SR9:**
  - marks on the matched ranges;
  - the passage under the way, with a right-to-left override shown as a sign and the marks still on the right characters;
  - optional Markdown `heading` positioned above `.find-passage` on a single truncated line (`overflow: hidden`, `white-space: nowrap`, `text-overflow: ellipsis`, `scrollWidth > clientWidth` on a long heading), `Marked` with `<mark class="mark">` from `heading_matched` inside `<bdi dir="auto">` (HTML as plain text, `\u202e` shown as `‹U+202E›` with mark intact right after it), heading-free `passage` (empty-body section omitting `.find-passage` and trailing `". "`), heading-only match marking only the heading, RTL heading with clean English passage, `.visually-hidden` `"in section "` framing, and omitted on both name-matched Markdown rows and plain-text rows without a heading;
  - "in the name", "in the text" and "near" read aloud;
  - the mark's contrast in light and dark (both `shell-design.test.ts` on tokens, including `--selected-row`, and `shell-find.test.ts` on rendered focused and unfocused rows);
  - nothing kept.
- **`src/kernel/store.test.ts`, SR10:**
  - format 7 to 8 with its copy, from `fixtures/format-7.sqlite`, written first by the kernel of format 7 (main), holding an accented name, a type with a `search: true` path (which format 7 takes and ignores) and an atom of it with text;
  - the indexes built;
  - an Atom of format 7 stopping.

## Related

- `the-shell-screens.md`: SC6 to SC13, search by name and the box
- `the-types.md`: T1, T2, T10, T11, `paths`
- `the-store-and-its-upgrades.md`: formats, ST3, ST5, ST6, ST11, ST12
- `the-api.md`: W1, W14, the secret folders
- `permissions.md`: what the time of a listing tells
- `the-files.md`: FL9 (built in Part 3, store format 12), indexing `atom.file*` text and markdown frontmatter fields while respecting W3/W14
