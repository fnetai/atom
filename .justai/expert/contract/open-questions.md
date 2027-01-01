---
tags:
  - atom
  - contract
  - open
  - design

summary: |
  What is not decided about Atom yet: the shape of an id, who made the
  seed atoms, a history of an atom, what happens to what names a removed atom, what the time of
  an answer tells, making another's folder hard to remove, who may change a role, being shut
  out by another, a flood of passkey challenges, names in the order of a person's language, and later parts of search (search by
  name is built in `the-shell-screens.md`, content search over `search: true` paths is built in `the-search.md`, and seed upgrades and changed seed atoms are built in
  `the-seed-upgrades.md`). What Atom asks of a flow it runs
  is built (`the-flows-atom-runs.md`); what is still open of it is said there.

queries:
  - "collation"
  # Questions
  - "Can a flood of passkey challenges lock people out?"
  - "What is not decided about Atom yet?"
  - "Does Atom keep a history of an atom?"
  - "How does Atom search?"
  - "What happens to the grants of a user that is removed?"

  # Noun/keyword phrases
  - "open questions"
  - "id format"
  - "history"
  - "search"
  - "dangling references"
  - "history of an atom"

  # Imperative/task forms
  - "See what is still to be designed in Atom"
  - "Decide a design question of Atom"

  # Symptoms
  - "Can the time of an answer tell whether an atom exists?"
  - "Why can the owner of a folder not remove it?"
  - "Who may change a role in Atom?"
---

# Open

Not decided. Each is settled in this folder, as rules, before code is written for it.

| Question | Known so far |
| --- | --- |
| What does an id look like? | The old ids are 8 characters, made from a counter and a secret. The kernel gives 12 random characters of digits and letters, so that two stores never give the same id. R4 says only what an id has to do; the shape is not part of the contract yet. |
| What happens to a seed atom that someone changed, when a newer seed is loaded? | Built in `the-seed-upgrades.md` (SU1 to SU9): Atom's own definitions changed by a later seed revision take the seed's doc (keeping name, type and system mark); settings gain missing keys; what people own or removed is never changed or made again. |
| Is there a history of an atom? | The old schema had a history table and removed it. An atom says who made it, who changed it last and how many times it changed (R12). What happened in what order is in the record of changes (`the-record-of-changes.md`, C1 to C9): which atom, what happened to it and who asked, for the last hundred thousand changes, read by the administrators. It does not hold what an atom was before a change, and it forgets, the sooner the more is written: whether Atom keeps earlier docs of an atom, a record of who changed what that lasts (an audit), which token wrote, and a limit on how much a user writes, are not decided. |
| What happens to what names an atom, when the atom is removed? | A grant names a user or a group, a membership names a user, a role's permission names a permission: each by the id in its name. Removing the atom leaves them behind, pointing at nothing. P9 removes the grant list of what is removed, and no more; for a removed user, its grant in the list of its directory goes (A50), and its other grants and memberships stay. This belongs with the types: a type says which of its places hold the id of another atom. |
| How much can the time of an answer tell? | A request about an atom does the same asking whether the atom is there or not (the folders of signing in are looked up, a permission is asked), so that a read the user may not do takes about as long as one of an atom that does not exist; no answer is made to take a fixed time. Under a host of the gateway it is the same (GW4): as many permissions are asked of a name nobody made as of an address that may not be opened, but asking a grant list takes longer the more grants it holds (about 1.5 ms for a thousand grants to groups), so a private address with a long list of its own can be told from none by the time of its refusal. A subtree closes the folders of signing in (P23): nothing in them is read, so neither the length of its pages nor their time tells what is in them. A list of the children of `rbac`, or a subtree of it, still leaves out after paging the grant lists named for what is in those folders: none is there today, and when signing in makes one, it will have to be closed as the folders are, and its changes left out of what is read of the record of changes (`the-record-of-changes.md`, C8). |
| Can someone make another's folder hard to remove? | Who may create in a folder may move into it an atom of theirs that has a grant list of its own, which the folder's owner may not see (P4) and so may not delete: removing the folder is then refused (P22), and only who moved it in, or an administrator, can take the atom out. That is what P22 asks, and nothing is lost; whether a folder's owner should be able to see, or to refuse, what is moved in is not decided. |
| Who may change a role? | A grant gives no more than its maker holds on the atom of its list (W16), when it is made. A role is an atom too: whoever may edit a role (which only an administrator can hand out, roles being in `system`) can add a permission to it after it was granted, and every grant of that role then gives it. Whether a role should be changed only by the administrators, or a change of a role asked of every list that names it, is not decided. |
| Shut out by another | A44 keeps a user from removing its own last way to sign in alone, and an administrator from changing the settings or removing a provider so that it keeps none. Another administrator can still do it to them: remove their last passkey or link, or the provider of it, while that is the only way on. Answered in `the-owner.md` (OW9): `avioos recover` from the machine gives an administrator a new way, turns that way on if `settings/sign-in` had it off, shows every other way that still signs in with 60-second removals, and writes an `atom.recovery` mark every administrator sees (with "This wasn't me" revoking the recovery-made way from any pre-existing way). A55's `AVIOOS_RECOVER` stays for stores outside a profile. |
| Can a flood of challenges hold out passkeys? | A challenge to sign in is kept until it is answered or five minutes pass; at most ten of one address and ten thousand in all wait (A18). Many addresses asking at once push out the challenges of others, and passwords still sign in. A challenge that Atom keeps nothing of until it is answered (signed with the key, its single use kept only for what is answered) would end that; it is not decided. |
| Are names listed in the order of a person's language? | Not yet: H14 (`the-hierarchy.md`) is one order for everybody. |
| Search | By name: built in `the-shell-screens.md` (SC8 to SC13). Over what atoms hold (fields a type marks `search: true`): built in `the-search.md` (SR1 to SR17). Relations (`links`, `backlinks`, `related`, MCP `atom_backlinks`/`atom_related`, Info sections, pressable note links in the reader, waking, sweep, daily round), vector storage, `VecFiller`/`VecSync`, server `VecRuntime`, `POST /api/v1/ask`, MCP `ask`, and Settings › Search by meaning (with shell-wide one-time outside notice): built in `the-meaning-and-relations.md`; `⌘K` "Close in meaning" remains designed. Still open: CJK/Thai word segmentation, and searching in another person's Atom. |
| Should a user be able to make `system: true` atoms in their own directory? | The seed's `role/owner` holds `system.create`, so a user may make `system: true` atoms in their own directory; whether it should is open (found reading `the-shell-changes-atoms.md`). Two questions found with it are answered in A49 (`who-is-asking.md`): a user's own grant in their directory is the administrators' alone to change, and a directory is named for a user only where its grant list holds that user's own grant as owner (asked when it is named; the administrators keep A51's reach). |
| Who is the creator of the seed atoms? | The old tool sets `created_by` to root after loading. |
| What does Atom ask of a flow it runs? | Built (`the-flows-atom-runs.md`, F1 to F14): one file that imports nothing but what Bun has, run in a process of its own when an administrator said that version may run, called with params and answered with what it returns. Still open there: a wall around the process, others than the administrators letting a version run, what a flow is told of who asks, per-user/structured secrets (`the-vault.md`, VT12), a body that is no JSON. |
