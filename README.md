# Atom

A small content management system that asks one thing: what do you want to keep, and
where. The schema and the hierarchy are not your problem.

There is one kind of record, the atom. Any atom can hold others, a type is an atom, and
the one who uses Atom builds the structure, the way everyone builds folders on a disk.

Atom runs on your own machine or under your own address: one process, with its store
inside it. It is written for [Bun](https://bun.com), on what Bun brings and nothing else.

## Where it is

| | |
| --- | --- |
| The contract: what Atom does, as rules with tests | here: [.justai/expert/contract](.justai/expert/contract/the-contract-of-atom.md) |
| The kernel: atoms, hierarchy, permissions, on a store in the same process | next |
| The API, sign-in, types, the registry, the gateway, running flows | after it |

## Working on it

```sh
bun install    # types for the editor and the type check; Atom itself has no dependencies
bun test       # the contract
bun run typecheck
```

| Folder | |
| --- | --- |
| `.justai/` | what this repository knows about itself: what Atom is, how it is built, and the rules, in words ([index](.justai/expert.md)) |
| `contract/` | the rules, as tests, and the `Model` they are written against |
| `seed/` | the system atoms every Atom starts with |
| `oracle/` | the old Atom, to ask what it did |
