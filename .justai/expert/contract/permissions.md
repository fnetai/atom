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
  that list decides alone. Rules P1 to P13.

queries:
  # Questions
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
  - "rules P1 to P13"
  - "sealed mark"
  - "GROUP_GRANTS_LIMIT"
  - "LOOK_AT_MOST"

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
`atom.delete`, `atom.share`, and the same six as `system.*`.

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
| P6 | An atom is governed by where it is now: a move changes who may do what. | old |
| P7 | A grant that is removed stops counting at once. | old |
| P8 | Asking about a permission that does not exist is an error, not a no. | new |
| P9 | Removing an atom removes its grant list. | new |
| P10 | Listing as a user comes in the order of the names, a page at a time, and a page holds only what the user may see. | new |
| P11 | A page of what a user may see can be short, even empty, without being the end, and its mark says only that the list goes on. | new |
| P12 | A grant counts only when its role is a role and its group is a group. | new |
| P13 | A grant list holds at most a thousand grants to groups. | new |

## Listing as a user

Atom looks at 10,000 children for one answer and answers with what it found. So a user who
may see little of a large folder gets short pages, even empty ones, and not a long wait.
Only a `next` of null says the list has ended.

The mark of such a page may stand for a child the user may not see. It is sealed: nobody
but Atom can read it, it is refused for another user, another folder or another permission,
and every mark of a list of children has the same length, whatever the name it stands for.
A page that holds the last child the user may see says so (`next` is null) even when
children the user may not see follow, as long as Atom could look to the end.

What listing does tell someone who may see nothing of a folder: how large the folder is,
in ten-thousands (the number of empty answers), and less exactly by how long an answer
takes. Whether that question may be asked at all is for whoever answers requests to decide,
by asking for `atom.list` on the folder itself before its children are listed.

## What counts as a role and as a group

A grant names a role by its id (`role_id`) and a group by its id (its name). Atom follows
them only to the real thing: a role is an `atom.role` directly under `roles`, a group is an
`atom.group` directly under `groups`. An atom of someone's own that only looks like a role,
with a permission below it, gives nothing to anyone, and neither does a thing of another
type that lies in the right place.

## What a question costs

A question asks the grant list for the user, in one search, and then goes through the
grants to groups of that list, of which there are at most a thousand (P13), asking of each
whether the user is a member. Its work does not grow with the grants to users: a folder
shared with ten thousand users is asked as fast as one shared with ten. And nothing that
someone can make outside the list (atoms that look like memberships, in a folder of their
own) is ever looked at.

A grant is read as it is and never by the store's own reader of JSON, so a grant with a doc
that such a reader would refuse cannot stop a question; it only gives nothing.

