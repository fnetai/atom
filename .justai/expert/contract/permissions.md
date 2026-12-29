---
tags:
  - atom
  - contract
  - permissions
  - rbac
  - roles
  - groups

summary: |
  Who may do what in Atom is data: users, groups, roles, permissions and grants are atoms. An
  atom is governed by the nearest atom on its path that has a grant list, itself included, and
  that list decides alone. Rules P1 to P23.

queries:
  # Questions
  - "Which permissions does the seed have?"
  - "How do permissions work in Atom?"
  - "How do I give a user access to an atom?"
  - "What is a grant list?"
  - "Why can nobody see an atom I created?"
  - "Do the permissions of a parent add to those of a child?"
  - "How is a role made in Atom?"
  - "How is a user added to a group in Atom?"
  - "Can someone learn the names of atoms they may not see?"
  - "Does a permission check get slower when a folder is shared with many users?"
  - "What can someone who may see nothing learn from listing a folder?"
  - "How many groups can a folder be shared with?"
  - "How much work can one listing of a folder cost?"
  - "Who is a member of a group in Atom?"
  - "What does the layer that answers requests have to check before it asks the kernel?"

  # Noun/keyword phrases
  - "atom.rbac"
  - "atom.rbac.user"
  - "atom.rbac.group"
  - "atom.role.permission"
  - "atom.group.member"
  - "role_id"
  - "atom.get atom.list atom.create atom.edit atom.delete atom.share"
  - "can(user, permission, atom)"
  - "childrenAs"
  - "rules P1 to P23"
  - "subtreeAs closing"
  - "Can someone count the atoms in sign-in by short pages?"
  - "Why does a subtree show the sessions folder but nothing in it?"
  - "sealed mark"
  - "GROUP_GRANTS_LIMIT"
  - "LIST_LOOK_AT_MOST"
  - "LOOK_AT_MOST"
  - "ASK_AT_MOST"
  - "GRANT_LIMIT"
  - "grant.fixed"
  - "atom.kept"
  - "subtreeAs"
  - "Does atom.get on a system atom ask for system.get?"
  - "How do I list a subtree as a user?"
  - "Can a listing say whether the user may also read each atom?"
  - "held PageAs also"
  - "Which grant list decides for an atom?"
  - "governing listedBelow"
  - "Can the rbac, roles, groups or permissions folder be moved or removed?"
  - "Can a grant list be renamed or moved?"
  - "members child of a group"

  # Imperative/task forms
  - "Grant a role on an atom to a user"
  - "Grant a role on an atom to a group"
  - "Check whether a user holds a permission on an atom"
  - "List the children a user may see"
  - "Understand the permission rule of Atom"

  # Symptoms
  - "permission.unknown"
  - "an atom is visible to nobody"
  - "a user lost access after a grant list was added below"
  - "the same atom is listed twice"
  - "a page has fewer atoms than the limit but next is not null"
  - "childrenAs returns an empty page that is not the end"
  - "a role I made does not give its permissions"
  - "atom.too_many"
  - "a permission check is slow for a user in many groups"
  - "a user I put in a group is not treated as a member"
  - "listing a folder as a user takes many short answers"
---

# Permissions

Who may do what is data. Users, groups, roles, permissions and grants are atoms, and a
question about a permission is answered from them.

## What it is made of

| Thing | Is | Lives |
| --- | --- | --- |
| permission | an `atom.permission`, such as `atom.get` | under `permissions` |
| role | an `atom.role`; each permission it holds is a child `atom.role.permission` **named by the id of the permission** | under `roles` |
| user | an `atom.user` | under `users` |
| group | an `atom.group` with a child `members` (`atom.group.member.folder`); each member is a child `atom.group.member` **named by the id of the user** | under `groups` |
| grant list | an `atom.rbac` **named by the id of the atom it is for** | under `rbac` |
| grant | a child of a grant list: `atom.rbac.user` or `atom.rbac.group`, **named by the id of the user or group**, with `role_id` in its doc | in the grant list |

The words in the last column are urns: `permissions`, `roles`, `users`, `groups`, `rbac`.
The permissions of the seed are `atom.get`, `atom.list`, `atom.create`, `atom.edit`,
`atom.delete`, `atom.share`, the same six as `system.*`, `address.open`, which opens an
address of the gateway (GW7 in `the-gateway.md`) and is asked as it is named, and five that
no role holds: `app.grant` (to let a version open atoms, `the-shell-and-its-apps.md`), `flow.run`, which is what a token of an administrator names to let a
version run, to write an address that runs a flow (F1, F2 in `the-flows-atom-runs.md`), to
write a trigger (TR4 in `the-triggers.md`), and to cancel a run (AC3 in `the-activity.md`); `changes.read`, which is what a token of
an administrator names to read the record of changes (C8 in `the-record-of-changes.md`); and `vault.read` and `vault.write`, which an unbound token of an administrator names to list, write, remove, or bind secrets of the vault (VT3, VT5, VT13 in `the-vault.md`; `vault.read` is also named on `403 permission.denied` for secret reveal under VT14, though reveal itself is session-only under A34 and is never granted to a bearer token).

## The rule

An atom is governed by the nearest atom on its path that has a grant list, itself included.
A user holds a permission on the atom when that list has a grant, to the user or to a
group the user is a member of, whose role holds the permission.

| Rule | | Kind |
| --- | --- | --- |
| P1 | Where no atom on the path has a grant list, nobody holds a permission. | old |
| P2 | A grant to a user gives the permissions of its role, on the atom and on everything below it. | old |
| P3 | A grant to a group gives them to the members of the group. | old |
| P4 | The nearest grant list on the path decides alone; lists further up do not add to it. | old |
| P5 | Listing as a user gives the children the user holds the permission on, each once. | old |
| P6 | An atom is governed by where it is now. | old |
| P7 | A grant that is removed stops counting at once. | old |
| P8 | Asking about a permission that does not exist is an error, not a no. | new |
| P9 | Removing an atom removes its grant list. | new |
| P10 | Listing as a user comes in H14's order, a page at a time, and a page holds only what the user may see. | new |
| P11 | A page of what a user may see can be short, even empty, without being the end, and its mark says only that the list goes on. | new |
| P12 | A grant counts only when its role is a role and its group is a group. | new |
| P13 | A grant list holds at most a thousand grants to groups. | new |
| P14 | Listing as a user asks at most ten thousand grants to groups for one answer, and then says where to go on. | new |
| P15 | A grant is small: its doc is at most a kibibyte. | new |
| P16 | A grant list and a grant are made where they belong and stay what and where they are; a grant list keeps its name. | new |
| P17 | The folders a permission is read from keep their urn, name, type and place, and are not removed. | new |
| P18 | A permission named `atom.*` is asked of a system atom as `system.*`, and where there is no `system.*`, nobody holds it there. | new |
| P19 | Listing as a user can say, for each atom shown, whether the user also holds a second permission. | new |
| P20 | A subtree as a user shows the atom and what is below it that the user may see, each after the one it is in; what is not shown hides what is below it; one answer looks at two thousand atoms at most. | new |
| P21 | What governs an atom can be asked: the atom whose grant list decides for it, or nothing. | new |
| P22 | The atoms at or below an atom that have a grant list of their own can be listed, at most as many as are asked for. | new |
| P23 | A subtree as a user can close atoms: a closed atom is shown as it would be, and nothing below it is shown or read, on that page or the next, so no page is short for what is there; at most a hundred atoms are closed in one subtree. | new |

## Listing as a user

Two ways: the children of one atom (`childrenAs`: P5, P10, P11, in H14's order), and an atom with what is below it (`subtreeAs`: P20, each atom after the one it is
in, in the order of their paths). In a subtree, an atom the user may not see hides what is
below it, even an atom below that the user may see: what is shown is always a tree. Both
come in pages as every list does (H15, H19), both look at two thousand atoms at most for
one answer (`LIST_LOOK_AT_MOST`), and both ask ten thousand grants to groups at most for one answer (P14). Both can be asked a second permission (P19): the page then says, for each atom
it shows, whether the user holds that too (`held`). That is how whoever answers requests
shows an atom the user may list and not read as its name alone, without asking once more
for every atom.

A system atom (`system: true`) is asked for `system.*` where `atom.*` is named (P18): who
may read the atoms of the seed is decided by `system.get`, and the same request works on
both kinds. A permission named `system.*` is asked as it is, of any atom. A permission of
someone's own that has no `system.*` beside it (an `atom.publish` with no `system.publish`)
is held by nobody on a system atom, and a listing that names it answers as for any other.

One answer does a bounded amount of work. Atom looks at 2,000 children for one answer
(P11, `LIST_LOOK_AT_MOST`), and asks at most 10,000 grants to groups (P14), and then answers with what it found
and says where to go on. So a user who may see little of a large folder gets short pages,
even empty ones, and not a long wait; and a folder whose children have long grant lists of
their own costs many short answers, not one that takes as long as all of those lists
together. Only a `next` of null says the list has ended.

The grants to groups of a list are asked whole or not at all: a list with more of them
than the answer may still ask is left, with its child, for the next answer. A child whose
grant list gives the user the permission by name costs nothing of the ten thousand; the
groups of a list are asked when the user is not named in it, or is named with a role that
does not hold the permission.

The mark of such a page may stand for a child the user may not see. It is sealed: nobody
but Atom can read it, it is refused for another user, another folder or another permission,
and every mark of a list of children has the same length, whatever the name it stands for.
A page that holds the last child the user may see says so (`next` is null) even when
children the user may not see follow, as long as Atom could look to the end.

What listing does tell someone who may see nothing of a folder: about how large the folder
is (the number of empty answers), and less exactly by how long an answer takes, which also
says something about how many children lie between two that are shown. Whether that
question may be asked at all is for whoever answers requests to decide, by asking for
`atom.list` on the folder itself before its children are listed.

## What counts as a role and as a group

A grant names a role by its id (`role_id`) and a group by its id (its name). Atom follows
them only to the real thing: a role is an `atom.role` directly under `roles`, a group is an
`atom.group` directly under `groups`. An atom of someone's own that only looks like a role,
with a permission below it, gives nothing to anyone, and neither does a thing of another
type that lies in the right place.

The same care one level down. A role holds a permission by a child of the type
`atom.role.permission` named by the id of the permission; a child of another type with
that name gives nothing. The members of a group are the children of the type
`atom.group.member` of its child named `members`, which has to be an
`atom.group.member.folder`; a member folder of another name, however it is typed, makes
nobody a member. So whoever may write to `members` of a group decides who is in it, and
nobody else does.

## What a question costs

A question asks the grant list for the user, in one search, and then goes through the
grants to groups of that list, of which there are at most a thousand (P13), asking of each
whether the user is a member. Its work does not grow with the grants to users: a folder
shared with ten thousand users is asked as fast as one shared with ten. And nothing that
someone can make outside the list (atoms that look like memberships, in a folder of their
own) is ever looked at.

## What a request asks before it changes something

Whoever answers requests asks the kernel more than `can` before some changes (`the-api.md`):
whether moving an atom changes what governs it, which it does when the atom has no grant
list of its own (`governing` of the atom, P21, is not the atom) and what governs it is not
what governs its new parent; and whether removing an atom removes something the user may
not remove, which is asked of each atom below it that has a grant list of its own
(`listedBelow`, P22: who asks for one more than it wants learns whether there are more).
Finding those atoms reads the whole subtree, however few it asks for. It asks inside the same transaction as the change, so that what it was answered still
holds when the change is written.

## Grant lists and grants stay what and where they are

A grant list is named by the id of the atom it governs, so its name is what points at that
atom. Were it renamed after the id of another atom, it would come to govern that one: the
owner of a folder of their own, who may change its grant list, could rename the list after
the members of the administrators and then join them. So (P16):

- A grant list is made only directly under `rbac`, and a grant only in a grant list.
- A grant list keeps its name; neither is moved.
- Nothing becomes a grant list or a grant by a change of its type, and neither stops being
  one: what was made as one stays one until it is removed.

Each of these is refused with `grant.fixed`. What a grant says can change: its role, and
whom it names (its name), which points it at another user or group; whoever answers
requests asks for `atom.share` on the atom of its list for that, as for making it. A grant
or a list can be removed; with a list go its grants. So a grant comes into a list only by being made there, and
that is where the thousand of P13 is counted.

## The folders a permission is read from

A permission is read from four folders, found by their urns: `rbac` (the grant lists),
`roles`, `groups` and `permissions`. Another atom in the place of one of them would decide
who may do what; one of them moved under a folder of someone's, or `system` with them,
would put every grant list under that folder's list. So (P17) these four keep their urn,
their name, their type, their system mark and their place, which is their path: they are
not moved or removed. The root they lie in, `system`, is kept the same way while it holds
one of them: its urn, by which they are found where they belong, its name, type and system
mark, and its place. Each of these is refused with `atom.kept`. Their config can change, and what is in them is atoms
like any other, kept by the rules above.

This holds for the folders where the seed puts them, directly under the root `system`. An
atom that carries one of these urns elsewhere, in a store the seed was not loaded into, is
not kept by it, so it can be put right and the seed loaded; that no request can give such
an urn is the API's rule (W18). But a root with the urn `system` and one of the four below
it is kept whatever its name and type, also when it was made in a store without the seed
by someone else, and the seed can then not be loaded into that store: the server loads the
seed before it answers anything. A store in which an Atom from before P17 moved `system`,
or one of the four away from it, is not kept by P17 at all.

A question reads the grant that names the user, and the grant to each group the user is
in, and it finds them by their type: whatever else lies in a grant list under the same
name is not read. So a grant is small (P15): its doc, which says a name, a type and a
role, is at most 1,024 bytes as JSON (`GRANT_LIMIT`), whether the grant is made or changed.
A move changes who may do what (P6): what governs an atom is asked
where the atom is at that moment.

A grant is read as it is and never by the store's own reader of JSON, so a grant with a doc
that such a reader would refuse cannot stop a question; it only gives nothing.

## For whoever answers requests

The kernel answers whoever calls it: `can`, `childrenAs` and `subtreeAs` are questions, and `create`,
`update`, `move` and `remove` do not ask who is calling. The layer that answers requests
from outside asks first, and has to mind what an answer gives away:

- `atom.name_taken`, `atom.urn_taken` and `atom.parent_not_found` each say that something
  is or is not there. Ask whether the caller may see the place before the operation is
  tried, and answer one who may not as if the place were not there.
- What a failure is about (`about`) can hold a name or the path of the store. Show the
  name of the failure, and decide what else is shown.
- Ask for `atom.list` on a folder before its children are listed as a user (above).
- Who may write under `rbac`, `roles` and `groups` decides who may do what everywhere.
