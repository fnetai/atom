---
tags:
  - atom
  - oracle
  - testing
  - postgresql

summary: |
  The oracle is the old Atom kept at arm's length: its PostgreSQL schema in a container of its
  own, with a thin Model over it, so that the contract can be run against it. `bun run
  oracle:up` starts it; with ATOM_ORACLE_URL set, `bun run test` asks it.

queries:
  # Questions
  - "How do I ask the old Atom what it did?"
  - "What is the oracle in the Atom repo?"
  - "How do I check a rule against the old Atom?"
  - "What does bun run oracle:up do?"
  - "Does the oracle touch an installation of Atom?"
  - "How do I see where the new Atom differs from the old?"

  # Noun/keyword phrases
  - "oracle"
  - "oracle/model.ts"
  - "oracle:up oracle:down"
  - "ATOM_ORACLE_URL"
  - "ATOM_ORACLE_ASK_NEW"
  - "ATOM_DB_DIR"
  - "atom-oracle container"

  # Imperative/task forms
  - "Start the old Atom's database in a container"
  - "Run the contract against the old Atom"
  - "Find out whether a behaviour is old or new"
  - "Remove the oracle container"

  # Symptoms
  - "ATOM_ORACLE_URL is not set: the old Atom is not asked"
  - "No queries/default in atom-db; set ATOM_DB_DIR"
  - "a query in the atom-oracle container never ends"
---

# How do I ask the old Atom what it did?

With the oracle: the old Atom's database schema (`fnetai/atom-db`, `queries/default`) in a
container of its own, and a thin `Model` over it (`oracle/model.ts`) that uses the schema the
way the old API did.

```sh
bun run oracle:up       # needs Docker and a checkout of fnetai/atom-db next to this repository
export ATOM_ORACLE_URL=postgres://postgres:oracle@127.0.0.1:54329/atom_oracle
bun run test            # the rules of kind old, against the old Atom
bun run oracle:down     # removes the container and what was in it
```

`ATOM_DB_DIR` names the checkout when it is somewhere else.

`fnetai/atom-db` is the earlier Atom and is not public. Without it the oracle cannot be
started; `bun run test` then runs the contract against what is in this repository only, and says
that the old Atom was not asked.

## Old or new?

To learn whether the old Atom keeps a rule, ask it about the rules of kind new as well:

```sh
ATOM_ORACLE_ASK_NEW=1 bun run test
```

The failures are differences, and `contract/the-contract-of-atom.md` lists the ones found.
Not every difference shows this way: where a rule needs something the old Atom never had (a
page, an order, a name for a failure), the `Model` over it adds that, and the rule passes.
One of them does not fail but hang: asking about H11 moves an atom under itself, and the old
Atom never returns. `bun run oracle:down` clears the query that stays behind.

## What it is not

- **Not an installation.** The database is empty, listens on 127.0.0.1 only, and holds what
  the tests put in and take out again.
- **Not a part of Atom.** Nothing in the new Atom imports from `oracle/`.
- **Not the reference for the HTTP API** of the old Atom, only for its model.

## Related

- `contract/the-contract-of-atom.md`
