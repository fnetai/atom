# The snapshot

A snapshot is a set of atoms written so that it belongs to no store. The seed of Atom
(`seed/system.yaml`: types, permissions, roles, groups, the first users) is one.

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

An atom of the file is the same atom as one in the store when it has the same name under
the same parent.

| Rule | | Kind |
| --- | --- | --- |
| S1 | Loading the seed puts every atom of it in the store, under the parent the file gives it. | old |
| S2 | A reference in the file becomes the id of the atom it points at. | old |
| S3 | Loading the same file again creates nothing and changes nothing. | old |
| S4 | After the seed, root and the administrators own the system; the guest holds nothing. | old |

The loader is `contract/snapshot.ts`. It uses the model only, so one piece of code loads
the seed into the old Atom and into the new one.
