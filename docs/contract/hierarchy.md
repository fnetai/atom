# The hierarchy

Atoms form trees. The one who uses Atom builds them; Atom gives the way to build, not the
structure. Any atom can hold others: a folder is only one type among the rest.

| Rule | | Kind |
| --- | --- | --- |
| H1 | An atom without a parent is a root. A parent that is given has to exist. | old |
| H2 | Two children of one parent cannot have the same name, whatever their types. | old |
| H3 | The same name under two parents is two atoms. | old |
| H4 | The path of an atom is the ids from its root down to itself. | old |
| H5 | An atom of any type can have children. | old |
| H6 | `children` lists the atoms directly below; `subtree` the atom with everything below it. | old |
| H7 | A move changes the parent, and the path of the atom and of everything below it follows. | old |
| H8 | A move to no parent makes the atom a root. | old |
| H9 | A move into a parent that has a child of that name is refused. | old |
| H10 | A move to a parent that does not exist is refused. | old |
| H11 | An atom cannot be moved under itself or under anything below it. | new |
| H12 | Removing an atom removes everything below it. | old |
| H13 | Two roots cannot have the same name either. | new |
