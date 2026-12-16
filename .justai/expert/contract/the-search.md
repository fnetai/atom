---
tags:
  - atom
  - contract
  - search
  - shell
  - index

summary: |
  Search made excellent, its first part (rules SR1 to SR12, designed, not built): names found
  without their accents unless the accents are typed, a near tier that forgives a typo, one's own
  atoms first within a tier; what atoms hold found by the fields their types say are text, in a
  word index ranked by BM25, answered with a short passage and where it matched; the box showing
  why each atom was found, its matches marked. Format 8 of the store. What the one who asks may
  not see is never found, counted, or worded, as before (SC10, SC11).

queries:
  # Questions
  - "How do I search what atoms hold?"
  - "Why does cafe find café?"
  - "Does search forgive a typo?"
  - "Why is this atom first in search?"
  - "Which fields of an atom are searched?"
  - "How does a type make its fields searchable?"
  - "Is content search built yet?"

  # Noun/keyword phrases
  - "search: true"
  - "content search"
  - "full-text search"
  - "typo tolerance"
  - "accent-insensitive"
  - "BM25"
  - "snippet"
  - "rules SR1 to SR12"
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
- a name typed with a slip;
- the words inside a note;
- and, in a list, to see why each result is there.

This part adds those, keeping everything SC8 to SC13 promise. Search by meaning (embeddings, a
model run locally) is a later part of its own.

## What is decided, and why

| | Why |
| --- | --- |
| **Accents optional, one way only.** | A person types `ogrenci` for `öğrenci` and `cafe` for `café`, on a phone above all; one who types the accent means it. So a search without an accent finds both, and one with an accent finds only what has it. Turkish's `ç`, `ğ`, `ö`, `ş`, `ü` count as accented letters here, as a Turk typing on a foreign keyboard expects; `ı` and `i` are already one (SC9). |
| **A typo is forgiven only where nothing better is found.** | Forgiving costs ranking: a near match must never come before a true one. So it is a fifth tier, read only while fewer than `limit` atoms were found, within the same bound (SC11). |
| **Types say what is text.** | Atom does not know which field of a doc is prose and which an id; the type does (T1, `paths`). A path a type marks `search: true` is indexed, and nothing else: no id, no number, no secret is ever made searchable by accident. |
| **Words for what atoms hold, trigrams for names.** | Names are short and found by what they hold (SC9). Text is long and found by its words: a word index (FTS5 `unicode61`) is small and ranks by BM25, which a trigram index cannot. |
| **Why it was found, said.** | A list that says "in the name" or shows the line it matched is one a person trusts; Apple's that shows a file and not why is the one they do not. |

## The rules (designed, not built)

| Rule | |
| --- | --- |
| SR1 | **Accents are optional where they are not typed.** Beside SC9's folding, the index keeps each name with its accents taken off: in Unicode's decomposed form (NFD), the combining marks (General Category `Mn`) removed, then composed again, after SC9's folding (so `İ` and `ı` are first one `i`); `ß`, `æ`, `ø` and other letters that are not a letter and a mark are left as they are. A `q` that holds no accented letter (one that this would change) is compared with names so taken off; a `q` that holds one is compared with SC9's folding alone, as today. The tiers of SC9 hold in both. |
| SR2 | **A near tier forgives a typo.** After SC9's four tiers, and only while fewer than `limit` atoms were found, where `q` has four characters or more, an atom is found whose name, or a word of it (SC9), is within one edit of `q` (four to seven characters) or two (eight or more): a letter added, left out, changed, or two side by side swapped (Damerau-Levenshtein), compared as SR1 compares. Its candidates are read from the trigram index by the trigrams of `q`, within SC11's 1,000 names; the near tier is best first by fewer edits, then as SC9 orders a tier. |
| SR3 | **One's own atoms first, within a tier.** Within each tier of SC9 and SR2, the atoms in the asker's own directory (SC10) come before the others; then SC9's order (the shorter name, the one changed last, the id). Nothing else is ranked by who asks: no record of what one opened is kept for search. |
| SR4 | **A type says which of its fields are text.** A path of a type (T1) whose value is a string, or a list of strings, may say `search: true`. What an atom holds at those paths, of its type and of what its type extends (T2), joined with a line between, its first 64 KiB of UTF-8 (cut at a character, never within one), is the atom's text. A path that holds anything else is passed over. The seed marks no path today; an app's types mark theirs. Nothing at or below a secret folder has text (W14), as it has no name in the index (SC12). |
| SR5 | **The store keeps a word index of the atoms' text, in the transaction that writes it.** The kernel keeps each atom's text, folded as SR1 folds it, in an FTS5 table with the `unicode61` tokenizer (its own diacritics removal off, as SR1 does it), contentless with `contentless_delete`, found by the atom's id: written in the transaction that makes the atom or changes its doc, removed in the one that removes it, and taken out or put in with what is below a secret folder as SC12 says. A type whose `search` paths change does not rewrite its atoms in its own transaction: each atom of it is indexed again when it is next written, and at the next start an Atom sweeps the atoms of every type changed since (the store keeps, per type, the revision of its paths it was swept for), a thousand atoms to a transaction, so that no write holds the store longer than ST11 lets. |
| SR6 | **`POST /api/v1/search` finds by name and by text.** Its body gains `in`: `"names"`, `"text"` or `"all"` (when not said, `"all"`); anything else is `400 input.invalid`. With `"all"`, the atoms found by name (SC9, SR1 to SR3) come first, then those found by their text and not by name (SR7). Each atom in the answer gains `found`: `"name"` or `"text"`; `matched`: for `"name"`, the ranges of the name that matched, as pairs of UTF-16 offsets; and, for `"text"`, `passage` (SR8). Everything else of SC8, SC10 and SC11 holds: who may ask, what is answered, `more`, and the bound, which name and text share (1,000 rows read, 1,000 atoms asked of, in one search). |
| SR7 | **Text is found by its words, best first.** `q`, folded as SR1 folds it, is split into words; an atom is found whose text holds every word, the last one as a word or the start of one (so that typing finds as one types). They come best first by BM25, then SR3's own directory first, then the one changed last, then by id. A word of one or two characters is matched only as a whole word. |
| SR8 | **A passage says where the text matched.** For an atom found by its text, after it is let be answered (SC10), Atom reads its text again from its doc (SR4) and answers `passage`: at most 160 characters around the first place that matched, cut at words, with `…` where it is cut, and `matched`, the ranges of it that matched. It is read only for the atoms answered, never more than `limit`. |
| SR9 | **The box says why, and marks it.** In the box (SC7), an atom found by name shows its name with the matched ranges marked (a `<mark>` of the design system, its text isolated as MK13 isolates it), and one found by text shows, under its way, the passage with its ranges marked, in `--text-small` and `--soft`. Atoms found by text come after those found by name, under no heading of their own. A reader of the screen hears "in the name" or "in the text" with each. No passage or range is kept anywhere (SC7). |
| SR10 | **Format 8 of the store.** The index's new keys (SR1), the word table and the per-type sweep record (SR5) are format 8: a store of format 7 is brought to it at start, with its copy (ST5, ST6), the name index built again with SR1's keys and the word table from every atom's text, holding the store while it is built, as SC13 says. An Atom of format 7 that has the store open stops (ST12). The folding's fingerprint (SC12) covers SR1's too: a change of either builds the index anew. |
| SR11 | **What search costs stays bounded.** SR2's candidates, SR7's rows and SR8's passages are within SC11: one search reads at most 1,000 rows of the indexes together and asks of at most 1,000 atoms, and reads at most `limit` docs for passages. A word index adds about the size of the text it holds (to be measured when built, as SC13's third was). |
| SR12 | **No new way to learn what one may not see.** What SC10 says of names holds of text and of passages: an atom whose text matches is answered only where the asker may get it and every atom above it, before it is counted; a passage is read only for an atom answered; nothing at or below a secret folder has text in the index. A hidden atom may keep one they may see from being found within the bound, and tells nothing more. |

## What it is not

| | |
| --- | --- |
| Search by meaning | Embeddings from a model run on the Atom, a vector index, and the fusion of both lists: a later part, as a provider of search beside the built-in index, with permissions still asked inside Atom (SR12). |
| The bytes of files | What an archive or an upload holds (`registry`, `uploads`) is not text of an atom. An app that wants its files found writes their text into a `search` path of its atom. |
| A record of what one opened | SR3 ranks by one's own directory alone. Ranking by what a person opens needs a record of it, kept for them alone; that is a design of its own, with the security role. |
| Search in another person's Atom | Step 8. |

## What other rules will say

| | What it says |
| --- | --- |
| SC8 | the body gains `in`; each atom gains `found`, `matched`, `passage` (SR6) |
| SC9 | the folding gains SR1's keys; a fifth, near tier (SR2); within a tier, one's own first (SR3) |
| SC11 | the bound covers name and text together (SR11) |
| SC12, SC13 | the index holds SR1's keys and the word table (SR5); format 8 (SR10) |
| SC7 (`the-shell-screens.md`) | the box marks why (SR9) |
| T1, T2 (`the-types.md`) | a path may say `search: true` (SR4) |
| ST2 (`the-store-and-its-upgrades.md`) | format 8 |

## Where it is to be tested

- **`src/kernel/fold.test.ts`, SR1:**
  - `cafe` and `café` folded alike, `café` keeping its accent;
  - `öğrenci` found by `ogrenci`, and `ogrenci` not by `öğrenci`;
  - `ß` and `ø` left as they are.
- **`src/kernel/find.test.ts`, SR2 and SR3:**
  - one edit at four to seven characters, two at eight;
  - a near match never before a true one;
  - none for three characters;
  - the near tier read only below `limit`;
  - one's own directory first within a tier.
- **`src/kernel/text.test.ts`, SR4, SR5, SR7:**
  - a type's `search` paths, its parent's too;
  - a non-string path passed over;
  - 64 KiB cut at a character;
  - written, changed and removed with the atom;
  - nothing below a secret folder;
  - a type's paths changed, and its atoms indexed at their next write and swept at start;
  - BM25 order;
  - the last word as a prefix;
  - one- and two-character words whole.
- **`src/server/search.test.ts`, SR6, SR8, SR11, SR12:**
  - `in` and its refusals;
  - `found`, `matched` and `passage`;
  - the passage's bounds and cuts;
  - a hidden atom's text never answered or counted, nor its passage read;
  - the bound shared.
- **`src/server/shell-find.test.ts`, SR9:**
  - marks on the matched ranges;
  - the passage under the way;
  - "in the name" and "in the text" read aloud;
  - nothing kept.
- **`src/kernel/store.test.ts`, SR10:**
  - format 7 to 8 with its copy, from the fixture;
  - the indexes built;
  - an Atom of format 7 stopping.

## Related

- `the-shell-screens.md`: SC6 to SC13, search by name and the box
- `the-types.md`: T1, T2, `paths`
- `the-store-and-its-upgrades.md`: formats, ST5, ST6, ST11, ST12
- `the-api.md`: W14, the secret folders
