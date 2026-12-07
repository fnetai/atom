# The oracle

The old Atom, kept at arm's length so that it can be asked what it did.

It is the PostgreSQL schema of `fnetai/atom-db` in a container of its own, with a thin
`Model` over it (`model.ts`) that uses the schema the way the old API did. The contract
runs against it (`oracle.test.ts`) when `ATOM_ORACLE_URL` is set.

```sh
bun run oracle:up       # needs Docker and a checkout of fnetai/atom-db next to this repository
export ATOM_ORACLE_URL=postgres://postgres:oracle@127.0.0.1:54329/atom_oracle
bun test                # the rules of kind old, against the old Atom
ATOM_ORACLE_ASK_NEW=1 bun test   # also the rules of kind new: the failures are the differences
bun run oracle:down     # removes the container and what was in it
```

The database is empty and local: it listens on 127.0.0.1, it holds what the tests put in
and take out again, and it is never an installation of anybody.

Asking the old Atom about H11 (`ATOM_ORACLE_ASK_NEW=1`) leaves a query running in the
container that does not end. `bun run oracle:down` clears it.

Nothing in the new Atom imports from this folder.
