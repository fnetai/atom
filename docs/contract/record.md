# The record

There is one kind of record, the atom.

| Field | |
| --- | --- |
| `id` | given by Atom |
| `parent_id` | the atom it is in, or none |
| `doc` | what the atom is: a JSON object. `doc.name` and `doc.type` are its name and type |
| `config` | how the atom is to be treated: a JSON object, or none |
| `urn` | a fixed address for an atom that code has to find, such as `types` or `role/owner`, or none |
| `created_at`, `updated_at`, `created_by`, `updated_by` | when and by whom |

`name`, `type`, `system` and `path` are read from the rest; they are not stored on their own.

| Rule | | Kind |
| --- | --- | --- |
| R1 | An atom has an id, a parent, a doc, a config, a urn, and when and by whom. | old |
| R2 | Name and type are what the doc says, and follow the doc. Renaming is changing `doc.name`. | old |
| R3 | A doc without a name or without a type is refused. | new |
| R4 | The id is given by Atom, differs for every atom and never changes. | old |
| R5 | The doc is kept as it was given. | old |
| R6 | An atom is a system atom when its doc says `system: true`. | old |
| R7 | An update replaces the doc, the config or the urn as a whole, and leaves the parts it does not name. | old |
| R8 | An atom is found by its urn. | old |
| R9 | What is not there is `null` to a read and `atom.not_found` to a change. | new |
| R10 | An update moves `updated_at` forward and records who made it. | new |
