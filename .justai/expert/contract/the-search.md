---
tags:
  - atom
  - contract
  - search
  - shell
  - index

summary: |
  Search made excellent, its first part (rules SR1 to SR12, built): names found
  without their accents (Latin, Greek, Cyrillic) unless the accents are typed; one's own atoms
  first within a tier; what atoms hold found by the fields their types say are text, in a word
  index written by the kernel itself, the last written first (never ranked by numbers taken from
  atoms one may not see); a near tier, after everything else, that forgives one typo; answered
  with a short passage and where it matched, which the box shows isolated and marked. Format 8 of
  the store. Bounded in rows, words and requests a second.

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
- the words inside a note;
- a name typed with a slip;
- and, in a list, to see why each result is there.

This part adds those, keeping everything SC8 to SC13 promise. Search by meaning (embeddings, a
model run locally) is a later part of its own.

## What is decided, and why

| | Why |
| --- | --- |
| **Accents optional for names, one way only.** | A person types `ogrenci` for `öğrenci` and `cafe` for `café`, on a phone above all; one who types the accent means it. So a name search without an accent finds both, and one with an accent finds only what has it. Turkish's `ç`, `ğ`, `ö`, `ş`, `ü` count as accented letters here, as a Turk typing on a foreign keyboard expects; `ı` and `i` are already one (SC9). Only Latin, Greek and Cyrillic letters lose their marks: in Thai, Hebrew or Devanagari a mark is part of the word. Text (SR7) is found both ways, as its index keeps one form. |
| **No ranking by numbers taken from the whole store.** | BM25 weighs a word by how many atoms hold it, those one may not see among them: the order of one's own atoms would tell how many hidden atoms hold a word one picks (shown by the security role with a probe), and ranking every match before the first costs in proportion to all of them. So text is answered the last written first, and among those answered, one's own first. Ranking by relevance comes back when it can be counted over what the asker may see alone. |
| **A typo is forgiven last, and only one.** | Forgiving costs ranking: a near match must never come before a true one, by name or by text. One edit, found exactly by keys with a letter left out (four-letter words included, a swap included), is better than two found by chance through shared trigrams. |
| **Types say what is text, and the kernel reads them.** | Atom does not know which field of a doc is prose and which an id; the type does (T1, `paths`). A path a type marks `search: true` is indexed, and nothing else: no id, no number, no secret is ever made searchable by accident. The kernel reads it itself, as SC12 made the name index independent of the server, so that no write, by whatever path, leaves old words in the index. |
| **Words for what atoms hold, trigrams for names.** | Names are short and found by what they hold (SC9). Text is long and found by its words: a word index (FTS5 `unicode61`, with a prefix index) is small; a prefix of three characters costs as a word, a longer one in proportion to the words that begin with it. |
| **Why it was found, said.** | A list that says "in the name" or shows the line it matched is one a person trusts; one that shows a file and not why is one they do not. |

## The rules (built)

| Rule | |
| --- | --- |
| SR1 | **Accents are optional for names where they are not typed.** Beside SC9's folding, the index keeps each name with its accents taken off: after SC9's folding (so `İ` and `ı` are first one `i`), each character whose Unicode script is Latin, Greek or Cyrillic is put in its decomposed form (NFD), its combining marks (General Category `Mn`) removed, and a combining mark that follows such a letter too, and composed again (Cyrillic `й` so becomes `и`, as `ё` becomes `е`: one way only, as SR1 is); characters of other scripts, and `ß`, `æ`, `ø` and other letters that are not a letter and a mark, are left as they are. Whether `q` holds an accented letter (one that this would change) is decided for the whole `q`: one that holds none is compared with names so taken off; one that holds one is compared with SC9's folding alone, as today. The tiers of SC9 hold in both; their three-character threshold is counted on the form compared. |
| SR2 | **A near tier forgives one typo, after everything else.** After SC9's four tiers and the atoms found by text (SR7), and only while at most `limit` atoms were answered (let be by SC10) and SC11's bound is not spent, where `q`, as SR1 compares it, is one word of four to 24 characters, an atom not already found by name or by text is found a word of whose name (from a start of a word as SC9 says to the next space, `.`, `_` or `-`, or the end) is within one edit of `q`: a letter added, left out, changed, or two side by side swapped. The index finds them exactly: it keeps, for each word of three to 25 characters of a name, as SR1 takes it off, the word itself and the word with each one of its characters left out; `q` and each of its own deletions, with their accents taken off as SR1 takes them whether or not `q` holds one, are looked up there, and each candidate is checked by Damerau-Levenshtein on those forms. They are answered the asker's own directory first (SR3), then as SC9 orders a tier. |
| SR3 | **One's own atoms first, within a tier.** Within each tier of SC9, among the atoms found by text, and in the near tier, the atoms in the asker's own directory (SC10) come before the others; then the order the tier says. Nothing else is ranked by who asks: no record of what one opened is kept for search. |
| SR4 | **A type says which of its fields are text.** A path of a type (T1) of kind `string` or `list`, without `ref`, may say `search: true`; `search` that is not true or false, or on a path of another kind or with `ref`, is `type.refused` (T10), and an atom's own `config.paths` may not say it (T10); Atom's own types (T11) mark none — with one exact closed 5-URN exception shared across SQLite and PostgreSQL (`FL9` in `the-files.md`, store format 12): `type/atom.file`, `type/atom.file.markdown`, `type/atom.file.text`, `type/atom.file.json`, and `type/atom.file.yaml` may mark `text` with `search: true` (and `atom.file.markdown` contributes an iterative bounded plain-text projection of string/string-list values in derived `doc.fields` in deterministic sorted own-key order before inherited `doc.text` — depth `<= 16`, nodes `<= 1,000`, shared with `SR8` `buildPassage` within the same 64 KiB cap), while no other `type/` type may mark `search: true` directly or inherit it via `extends`. What an atom holds at those paths, its type's first and then what it extends in the order of the chain (T2), each type's paths in their order, a string as it is and each string of a list on a line of its own, joined with a line between, its first 64 KiB of UTF-8 (cut at a character, never within one), is the atom's text. Nothing at or below a secret folder has text (W14), as it has no name in the index (SC12). |
| SR5 | **The store keeps a word index of the atoms' text, written by the kernel, whoever writes.** The kernel reads SR4's paths itself, from the type atoms under `types` and what they extend (T1, T2), as the store has them in the transaction, and keeps each atom's text, with accents taken off as SR1 takes them from any script it names, in an FTS5 table with the `unicode61` tokenizer, `remove_diacritics 0` (SR1 does it), `categories 'L* N* Co M*'` (a mark SR1 leaves is part of its word) and `prefix='3'`, contentless with `contentless_delete`, its rows mapped to atoms' ids: written in every transaction that makes an atom, changes its doc or its type, whoever calls it (a request, the server's own writes, the seed, a snapshot, a seed upgrade, a tool that opens the kernel); removed in the one that removes it; a write that leaves an atom no text removes what it had; taken out or put in with what is below a secret folder as SC12 says. A part of a transaction that is undone leaves nothing in it. A change of the `search` paths a type has, its own or by what it extends (T2), does not rewrite its atoms in its own transaction: each atom of it is indexed again when it is next written, and, once the change is committed, the Atom that made it sweeps the atoms of every type whose paths differ from those they were indexed for (the store keeps, per type, a fingerprint of its paths with those of what it extends, the one the swept text was read with, so that paths changed again while a sweep runs are swept again), at most a thousand atoms or 4 MiB of text to a transaction, their text read and folded before the transaction begins, at most 64 MiB of docs read for one transaction, other requests answered between transactions; in the transaction, an atom whose revision is not the one its text was read at, that is no longer there, or that is now at or below a secret folder, is passed over (what wrote it since indexed it, or took it out); the word table is built and swept in the order the atoms were changed, the oldest first, so that the last written stays the last changed; an Atom that starts finishes a sweep another left. Until an atom is swept, it is found by the text it had. The kernel takes a path's `search` only where SR4 allows it, `true` on a `string` or `list` path without `ref`, of a type whose urn is not of `type/` (or one of the exact closed 5-URN allowlist `type/atom.file`, `type/atom.file.markdown`, `type/atom.file.text`, `type/atom.file.json`, `type/atom.file.yaml` of `FL9`, store format 12 across SQLite and PostgreSQL, with zero `extends` leakage to other `type/` types); any other, as a store of format 7 or a snapshot may hold, is passed over. |
| SR6 | **`POST /api/v1/search` finds by name and by text.** Its body gains `in`: `"names"`, `"text"` or `"all"` (when not said, `"all"`); anything else is `400 input.invalid`. With `"all"`, the atoms found by name in SC9's four tiers (SR1, SR3) come first, then those found by their text and not by name (SR7), then SR2's near tier. Each atom in the answer gains `found`: `"name"`, `"text"` or `"near"`; `matched`: the ranges that matched, of `name` where `found` is `"name"` or `"near"` and of `passage` where it is `"text"`, each `[start, end)` in UTF-16 code units of that string as answered, mapped from the folded form back to the characters it came from (a range covers whole code points and the combining marks after them; for the near tier, the word or name within the edit); and, for `"text"`, `passage` (SR8). Everything else of SC8, SC10 and SC11 holds: who may ask, what is answered, `more`, and the bound, which name and text share. |
| SR7 | **Text is found by its words, the last written first.** `q`, with its accents taken off as SR1 takes them whether or not it holds one, is split into words as the word table's tokenizer splits it, at most eight (more is `400 input.invalid`). Each word is given to the index as a string, its quotes doubled, so that nothing of `q` is an operator; the last one, of three characters or more, as the start of a word too. An atom is found whose text holds every word; a word of one or two characters is matched only as a whole word. Rows are read in the order the word table was last written, the most recent first (a change of an atom's text writes it under a new row), at most what is left of SC11's 1,000. Of those answered: the asker's own directory first (SR3), then the one changed last, then by id. No number taken from other atoms' text (how many hold a word, how long texts are) orders what is answered. Where more atoms match than were read, `more` is true. |
| SR8 | **A passage says where the text matched.** For an atom found by its text, from the doc read for the answer, not read again (at most `limit` docs parsed in one search), Atom answers `passage`: at most 160 code points, `…` counted, around the first place its text (SR4) holds every word of `q`, cut at words, with `…` where it is cut, and `matched` (SR6) within it. Where today's text no longer holds them (an atom not yet swept, SR5), `passage` is its first 160 code points and `matched` is empty. |
| SR9 | **The box says why, and marks it, isolated.** In the box (SC7), an atom found by name or near shows its name with the matched ranges marked, and one found by text shows, under its way, the passage with its ranges marked, in `--text-small` and `--soft`. Both are someone's text: cut at the ranges the server sent first, each piece then shown as MK13 shows a name (its control and direction characters as signs, never acted on), the whole isolated (`<bdi dir="auto">`), and a mark of Find (`Mark`, in `src/shell/views/find.tsx` and `find.css`, with its tokens, its contrast checked in light and dark, UX4) around each matched piece; nothing of them is ever markup. Atoms found by text and near come after those found by name, under no heading of their own. A reader of the screen hears "in the name", "in the text" or "near" with each. No passage or range is kept anywhere (SC7). |
| SR10 | **Format 8 of the store.** SR1's keys, SR2's deletion keys, the word table, its row map to atoms' ids, and the per-type fingerprints (SR5) are format 8: a store of format 7 is brought to it at start, with its copy (ST5, ST6), the name index built again with SR1's and SR2's keys and the word table from every atom's text, holding the store while it is built, as SC13 says; measured on 10,000 atoms (5,000 accented names and 5,000 text notes, Bun 1.4.5 on macOS): rebuilt in ~504 ms, vacuumed total 18.1 MiB vs 6.8 MiB core (~2.66×), with 11.3 MiB in search indexes (`name_del` 5.7 MiB, `name_key` 2.8 MiB, `name_text` and row map 2.0 MiB, `atom_text` and row map 0.8 MiB); past ST11's five seconds, other Atoms fail `store.busy` while it runs. An Atom of format 7 that has the store open stops (ST12). The folding's fingerprint (SC12) covers SR1's too: a change of either builds the name index and the word table anew. |
| SR11 | **What search costs stays bounded.** One search reads at most 1,000 rows of the indexes together (SC9's tiers, SR7's word table, SR2's deletion keys), scores none it does not read, asks of at most 1,000 atoms, computes `matched` ranges only for the atoms answered, and parses at most `limit` docs for passages. With `first_in` (SR13), one request runs two passes in the same `reading()` snapshot and counts as **one** search against the ten-a-second limit: the first pass scans up to `1,001` visible descendants strictly under `first_in` via `scanPlacesAs` (`order: "path"`, `limit: 1,001`, `maxVisited: 4,004`, skipping closed subtrees and secret folders — reading at most `4,004` rows in the scan), then either scores those `<= 1,000` visible atoms (reading those up to `1,000` atoms a second time by id for `updated_at`, and running one single-pass `atom_text` lookup using `+t.rowid IN (...)` on SQLite / `id = ANY($1)` on PostgreSQL, reading at most `1,000` matching rows) or falls back to `1,000` index rows; the second pass reads at most `1,000` index rows outside `first_in`'s subtree — asking permission of up to about `2,000` atoms for the matches of both passes, and in the scan of up to `4,004` atoms and `10,000` grants to groups (`<= 2 × limit` docs parsed for passages; note: SQLite FTS5's single-pass `+t.rowid IN (...)` prefix scan still visits the word's posting list once). `classifyNameMatch` scans word starts in place via `startsWith(qComp, offset)` without copying tails (`10.38 ms` average for 1,000 names of 255 bytes on Bun 1.5.0, macOS). Measured on SQLite (Bun 1.5.0, macOS, real seed): worst-case mix (990 long readable names, 2,990 closed siblings, 9 lists of 1,000 group grants, 1,000 long names outside) `94.46 ms` median (`135.03 ms` max) for both passes together. `q` gives at most eight words to the word table. A user, all their sessions and tokens together, makes at most ten searches a second in one Atom (counted by each Atom of a store on its own); past that, `429 search.too_many`, a new failure, with `Retry-After` and `wait` in seconds, as `sign_in.too_many` says them. The shell waits 120 ms after a key and has one search on its way at a time (SC7), so one person typing stays under it. |
| SR12 | **No new way to learn what one may not see, and what remains said.** What SC10 says of names holds of text, near matches and passages: an atom is answered only where the asker may get it and every atom above it, before it is counted, and SC10's built-in ID-named atom types (`#261`) are never matched or answered; a passage is read only for an atom answered; nothing at or below a secret folder has text or deletion keys; no order is taken from atoms the asker may not see (SR7). With `first_in` (SR13), missing, unreadable (self or any ancestor), secret, governed-secret, and agent `settings/sign-in` folders all answer one `404 atom.not_found` before any search index is read (checking the target itself first, then its ancestors); `inside_more` is true only when matches were cut by `limit` or by the read cap (never merely because the folder holds more than 1,000 descendants). A hidden atom may keep one they may see from being found within the bound. And, as `permissions.md` says of listing, the time a search takes grows with the atoms it reads that the asker may not see, up to SC11's bound — and with `first_in`, the small-folder road is chosen by the count of atoms the asker may see (`scanPlacesAs`, skipping closed subtrees), though the scan stops after 4,004 rows or 10,000 grants to groups (P14), and what the asker may not see counts among them: each closed atom, and up to about 200 below it. Then the global index road answers, and `inside`, `inside_more` and which matches are found can change. So one who may add atoms to a folder that holds some 3,000 or more such rows (some 20 large closed folders are enough) can learn about how many there are, and exactly up to 4,004; a few hidden atoms with very long group lists do the same. Time tells roughly how large a folder is, as listing does. One who may see nothing can learn, by timing many searches, about how many atoms hold a word or a name (SR11's rate makes it slower to learn). It tells nothing else. |
| SR13 | **`first_in` puts one folder's descendants first in `POST /api/v1/search`.** `POST /api/v1/search` takes optional `first_in`, a non-empty atom id string with no control characters (anything else is `400 input.invalid`). Guest and atom-bound tokens (including place-bound agent keys) are refused `403 permission.denied` as in SC8. Before any search index is read, Atom checks `atom.get` and all search exclusions (secret folders, governed-secret grant lists, agent `settings/sign-in`, token `system.get`/`atom.get`) on `first_in` itself first and then every atom above it (from `own` when `first_in` lies at or below the asker's own directory, else from the root); missing or refused answers one `404 atom.not_found` (running one dummy permission check on missing `first_in` for W3 timing parity). Within the same `reading()` snapshot, two passes run with the same `limit`, `in`, and server-derived `own` (`from` is never `first_in`): (1) `place: { under: first_in }`, strictly below `first_in` (excluding `first_in` itself), and (2) `place: { outside: first_in }`, everything else including `first_in` itself and excluding everything strictly below `first_in` (even matches beyond `limit`). Pass 1 checks visible descendants via `scanPlacesAs` (`limit: 1,001`, `maxVisited: 4,004`, excluding secret folders): when not truncated and holding at most 1,000 visible descendants, pass 1 scores them directly using the shared pure tier/ranking helpers (`src/kernel/search-rank.ts`) so `> 1,000` matches outside cannot hide a match inside; otherwise pass 1 uses the global indexes with a candidate-only path filter (skipped rows still count as read). The answer is `{ atoms, inside, inside_more, more }`: `atoms` concatenates pass 1 then pass 2, `inside` is the count of pass 1 atoms returned, `inside_more` is pass 1's `more`, and `more` is pass 2's `more`. Without `first_in`, the answer remains `{ atoms, more }`. `Model.findAs` and MCP `atom_search` do not take `first_in`. |

## What it is not

| | |
| --- | --- |
| Ranking by relevance | BM25 and its kin weigh by the whole store; they come back when counted over what the asker may see alone. |
| Search by meaning | Embeddings from a model run on the Atom, a vector index, and the fusion of both lists: a later part, as a provider of search beside the built-in index, with permissions still asked inside Atom (SR12). |
| Two typos | One edit, found exactly (SR2). Two would be found by chance, or cost much more. |
| Words of Thai, Chinese or Japanese | `unicode61` does not cut a run of these into words: `東京` finds a text that begins a run with it, not one inside. A segmenter is a later part. |
| The bytes of files | What an archive or an upload holds is not text of an atom. An app that wants its files found writes their text into a `search` path of its atom. |
| A record of what one opened | SR3 ranks by one's own directory alone. Ranking by what a person opens needs a record of it, kept for them alone; that is a design of its own, with the security role. |
| Search in another person's Atom | Step 8. |

## What other rules gain

| | What it says |
| --- | --- |
| SC8, W1 (`the-api.md`) | the body gains `in`; each atom gains `found`, `matched`, `passage` (SR6); `429 search.too_many` past ten a second for a user (SR11); more than eight words of text `400 input.invalid` (SR7), with `in` `"names"` too |
| `failures.md`, `ErrorCode` (`contract/model.ts`) | `search.too_many` (SR11) |
| SC9 | the folding gains SR1's keys; a near tier after the text (SR2); within a tier, one's own first (SR3) |
| SC10 | holds of text, near matches and passages (SR12) |
| SC11 | the bound covers names, text and deletion keys together (SR11) |
| SC12, SC13 | the index holds SR1's and SR2's keys and the word table (SR5); format 8 (SR10); `Model.findAs(user_id, permission, text, limit?, within?)` (`contract/model.ts`) and the kernel's `findAs(user_id, permission, text, limit?, also?, from?, within?)` answer SC9 to SC11, SR1 to SR3, SR7 and SR11, each atom with `found` and `matched`, the old Atom still answering nothing; `passage` is the server's (SR8) |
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
  - the last written first;
  - the order of what is answered the same whatever hidden atoms hold.
- **`src/kernel/find.test.ts` and `src/kernel/postgres.test.ts`, SR13:**
  - seeded equivalence proof: `{ under }` small-folder road equals unscoped `findAs` filtered to the folder in the exact same order (accents, Turkish i, emoji, 1–2 chars, long names, equal names, name/text/near, `from: own`);
  - exactly 1,000 and 1,001 descendants under the folder (`inside_more` never leaks size);
  - `{ outside }` excludes everything strictly under `first_in` (keeping `first_in` itself) and counts skipped rows as read;
  - match in a hidden part of `first_in` appears in neither part;
  - pinned `EXPLAIN QUERY PLAN` (SQLite) and `EXPLAIN (FORMAT JSON)` (PostgreSQL) for the subtree probe and single-pass text lookup.
- **`src/server/search.test.ts`, SR6, SR8, SR11, SR12, SR13:**
  - `first_in` ordering, `inside`, `inside_more`, `more`, `first_in` itself in the second part, independent `limit`, unchanged response without `first_in`;
  - missing, unreadable (self and ancestor), secret, governed-secret, and agent `settings/sign-in` refusals are one `404` before any index is read;
  - atom-bound token / place-bound agent refused `403`, unbound token `system.get` enforced, unbound agent `404` above readable folders;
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
  - "in the name", "in the text" and "near" read aloud;
  - the mark's contrast in light and dark (both `shell-design.test.ts` on tokens and `shell-find.test.ts` on rendered focused and unfocused rows);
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
