---
tags:
  - atom
  - contract
  - open
  - design

summary: |
  What is not decided about Atom yet: what a type makes its atoms keep, whether a type can
  change, the shape of an id, a changed seed atom, who made the seed atoms, a record of
  changes, what happens to what names a removed atom, a passkey or a provider as proof, being shut out by another, a flood of passkey challenges, search, and what Atom asks of a flow it runs.

queries:
  # Questions
  - "Can I prove who I am with a passkey instead of my password?"
  - "Can a flood of passkey challenges lock people out?"
  - "A user who signed in with a provider cannot make a token"
  - "sign_in.again for a user without a password"
  - "What is not decided about Atom yet?"
  - "Does Atom check an atom against its type?"
  - "What do doc.paths and config.validations of a type do?"
  - "Does Atom keep a history of an atom?"
  - "How does Atom search?"
  - "What happens to the grants of a user that is removed?"

  # Noun/keyword phrases
  - "open questions"
  - "type system"
  - "doc.paths"
  - "config.validations"
  - "extends"
  - "id format"
  - "history"
  - "search"
  - "dangling references"
  - "record of changes"

  # Imperative/task forms
  - "See what is still to be designed in Atom"
  - "Decide a design question of Atom"

  # Symptoms
  - "a type does not stop an atom that breaks its rules"
  - "Can the time of an answer tell whether an atom exists?"
  - "Why can the owner of a folder not remove it?"
  - "Who may change a role in Atom?"
---

# Open

Not decided. Each is settled in this folder, as rules, before code is written for it.

| Question | Known so far |
| --- | --- |
| What does a type make its atoms keep? | The seed says it as data: `doc.paths` (fields and references), `config.validations` (which types may be a child or a parent, how many there may be), `extends`. The old Atom never checks any of it; only its snapshot tool reads `paths`. This is designed, not carried over. |
| Can the type of an atom change? | The old Atom lets `doc.type` change like any field. |
| What does an id look like? | The old ids are 8 characters, made from a counter and a secret. The kernel gives 12 random characters of digits and letters, so that two stores never give the same id. R4 says only what an id has to do; the shape is not part of the contract yet. |
| What happens to a seed atom that someone changed, when a newer seed is loaded? | The old tool overwrites it. |
| Is there a history of an atom, and a record of what changed? | The old schema had a history table and removed it. Today an atom says who made it, who changed it last and how many times it changed (R12); nothing says what happened in what order. Several Atoms on one store, a flow that waits, and anyone asking "who changed this" will each want an ordered record of changes. It can come with a later format of the store. |
| What happens to what names an atom, when the atom is removed? | A grant names a user or a group, a membership names a user, a role's permission names a permission: each by the id in its name. Removing the atom leaves them behind, pointing at nothing. P9 removes the grant list of what is removed, and no more; for a removed user, its grant in the list of its directory goes (A50), and its other grants and memberships stay. This belongs with the types: a type says which of its places hold the id of another atom. |
| How much can the time of an answer tell? | A request about an atom does the same asking whether the atom is there or not (the folders of signing in are looked up, a permission is asked), so that a read the user may not do takes about as long as one of an atom that does not exist; no answer is made to take a fixed time. A subtree closes the folders of signing in (P23): nothing in them is read, so neither the length of its pages nor their time tells what is in them. A list of the children of `rbac`, or a subtree of it, still leaves out after paging the grant lists named for what is in those folders: none is there today, and when signing in makes one, it will have to be closed as the folders are. |
| Can someone make another's folder hard to remove? | Who may create in a folder may move into it an atom of theirs that has a grant list of its own, which the folder's owner may not see (P4) and so may not delete: removing the folder is then refused (P22), and only who moved it in, or an administrator, can take the atom out. That is what P22 asks, and nothing is lost; whether a folder's owner should be able to see, or to refuse, what is moved in is not decided. |
| Who may change a role? | A grant gives no more than its maker holds on the atom of its list (W16), when it is made. A role is an atom too: whoever may edit a role (which only an administrator can hand out, roles being in `system`) can add a permission to it after it was granted, and every grant of that role then gives it. Whether a role should be changed only by the administrators, or a change of a role asked of every list that names it, is not decided. |
| A passkey as proof | A27 asks proof of what signs a user in; today that is its password, and a code of its second step. A passkey as proof would need a challenge given with the request it proves, as adding a passkey has; it is not built, so a user with a passkey proves with its password. |
| Shut out by another | A44 keeps a user from removing its own last way to sign in alone, and an administrator from changing the settings or removing a provider so that it keeps none. Another administrator can still do it to them: remove their last passkey or link, or the provider of it, while that is the only way on. Then only `ATOM_RECOVER` (A55), from the machine, lets one back in, as A38 asks whether administrators have ways, not whether those ways are on. A38 asking which ways are on would close it; it is not built. A38 also counts every link, while A44 counts only a link that still holds (A24). |
| A provider as proof | A user that came in new by a provider (A25) has no password, so it has no proof to give (A27): it cannot link another provider, add a passkey or a second step, or make a token, until an administrator sets it a password. A provider as proof would send the browser to the provider again, with `prompt=login` and `max_age`, for the request it proves; it is not built. |
| Can a flood of challenges hold out passkeys? | A challenge to sign in is kept until it is answered or five minutes pass; at most ten of one address and ten thousand in all wait (A18). Many addresses asking at once push out the challenges of others, and passwords still sign in. A challenge that Atom keeps nothing of until it is answered (signed with the key, its single use kept only for what is answered) would end that; it is not decided. |
| Search | The old API has a where-language over name, type, id and path. Nothing over the content of a doc. |
| Who is the creator of the seed atoms? | The old tool sets `created_by` to root after loading. |
| What does Atom ask of a flow it runs? | How it is started, how it says it is alive, how it is called inside the host, as a worker, as a process. With the Flownet side. |
