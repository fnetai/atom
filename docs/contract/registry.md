# The registry

Where what Flownet builds is kept: packages, forms, flows, nodes, resources, each with its
versions. Taken from reading the old API (`fnetai/atom-api`, `src/service/fnet-scoped-entity`);
it has no part in the database, so the oracle cannot be asked. The tests come with the registry.

```text
services / fnet.flow            (fnet.flow.service)
  @scope                        (fnet.flow.scope)
    @scope/name                 (fnet.flow)
      1.2.3                     (fnet.flow.version)
```

The same shape holds for `package`, `form`, `node` and `resource`.

| Rule | |
| --- | --- |
| G1 | A name is an npm package name with a scope: `@scope/name`. |
| G2 | Publishing makes the scope and the entry when they are not there, and then the version. |
| G3 | Whoever first publishes into a scope owns it: the scope gets a grant list with that user as owner. The administrators are owners of every grant list. |
| G4 | A version is published under an exact number, `x.y.z`, once. Publishing it again is refused. |
| G5 | A version is read by an exact number or by a range (`^0.1`); a range gives the highest version that satisfies it. |
| G6 | Reading a version answers with the scope, the entry and the version. For each of the three, a user without `atom.get` on it gets its name and nothing else. |
| G7 | The files of a version are sent after publishing, as one archive (`.zip`, `.tar`, `.tgz`), and are kept unpacked under `<name>/<version>/`. The version records where. |
| G8 | Where files are kept is data: storage providers are atoms below the type atom of the version. |
