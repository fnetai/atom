---
tags:
  - atom
  - contract
  - snapshot
  - seed
  - import
  - export

summary: |
  A snapshot is a set of atoms in a file that belongs to no store: ids are local to the file
  and references are rewritten when it is loaded. The seed of Atom is one. Loading is repeatable:
  the same file loaded again changes nothing. Rules S1 to S5.

queries:
  # Questions
  - "What is a snapshot in Atom?"
  - "What is the seed of Atom?"
  - "How do the system atoms get into a new Atom?"
  - "What is the format of seed/system.yaml?"
  - "How are references between atoms kept in a snapshot?"
  - "What do dependsOn and deferredDependsOn mean?"

  # Noun/keyword phrases
  - "snapshot"
  - "seed/system.yaml"
  - "version 0.1.1"
  - "dependsOn"
  - "deferredDependsOn"
  - "ref: true"
  - "deferred: true"
  - "loadSnapshot"
  - "readSnapshot"
  - "rules S1 to S5"
  - "Does a snapshot follow extends?"

  # Imperative/task forms
  - "Load the seed into a store"
  - "Load a snapshot twice"
  - "Write a reference to another atom in a snapshot"
  - "Understand how a snapshot is loaded"

  # Symptoms
  - "Snapshot: the parent of an atom is not loaded"
  - "Snapshot: the type of an atom is not in the snapshot"
  - "a reference holds a number instead of an id"
---

# The snapshot

A snapshot is a set of atoms written so that it belongs to no store. The seed of Atom
(`seed/system.yaml`: types, permissions, roles, groups, the first users, the directory of `user/root`, the folders and settings of signing in, the root of the registry, the one atom of it that is no system atom, and the folders where the registry keeps what it knows of uploads and archives) is one.

```yaml
version: 0.1.1
atoms:
  - id: '41'                 # local to the file
    parent_id: '2'           # a local id, or null
    doc: { name: atom.group.member, type: atom.type, system: true, paths: [...] }
    config: null
    urn: type/atom.group.member
    dependsOn: ['2']         # what has to exist before it: its parent, what it refers to
    deferredDependsOn: []    # references that may point forward in the file
```

A place in a doc that holds the id of another atom is a reference. The type of the atom
names such places in `doc.paths` (`ref: true`), and an atom can name its own in
`config.paths`. In the file a reference holds a local id; loading puts the id of the atom
in the store there. A reference marked `deferred: true` is filled in after every atom exists.
The places a type has by `extends` count too (S5, T2 in `the-types.md`). The name of a grant list cannot be such a reference: a grant list keeps its name (P16), so
the atom it names has to be loaded before it.

An atom of the file is the same atom as one in the store when it has the same name under
the same parent.

| Rule | | Kind |
| --- | --- | --- |
| S1 | Loading the seed puts every atom of it in the store, under the parent the file gives it. | old |
| S2 | A reference in the file becomes the id of the atom it points at. | old |
| S3 | Loading the same file again creates nothing and changes nothing. | old |
| S4 | After the seed, root and the administrators own the system; the guest holds nothing. | old |
| S5 | A reference a type has by what it extends is a reference too. | new |

The loader is `contract/snapshot.ts`. It uses the model only, so one piece of code loads
the seed into the old Atom and into the new one. `seed/system.yaml` also carries `revision`,
and its atoms carry `since` and `changed` for seed upgrades (`the-seed-upgrades.md`, SU1); the
snapshot loader reads none of those fields.
