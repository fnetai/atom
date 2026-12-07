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
