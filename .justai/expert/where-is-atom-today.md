---
tags:
  - atom
  - status
  - roadmap

summary: |
  Today Atom is its contract: the model written as rules with tests, checked against the old
  Atom, and the seed. There is no kernel yet. It is built in this order: kernel, API and
  sign-in, types, registry, gateway and running flows, orchestration, interface.

queries:
  # Questions
  - "What exists of Atom today?"
  - "Can I install Atom?"
  - "Is there a server in the Atom repo?"
  - "What is built next in Atom?"
  - "In what order is Atom built?"

  # Noun/keyword phrases
  - "Atom status"
  - "Atom roadmap"
  - "phases of Atom"
  - "kernel, API, types, registry, gateway, orchestration, interface"

  # Imperative/task forms
  - "See what is done and what is not in Atom"
  - "Find out which part of Atom to work on next"

  # Symptoms
  - "There is no src folder in the Atom repo"
---

# Where is Atom today?

| | Today |
| --- | --- |
| The contract: record, hierarchy, permissions, snapshot, as rules with tests | exists; the 29 rules taken from the old Atom pass against it |
| The seed: the system atoms every Atom starts with (`seed/system.yaml`) | exists, taken from the old Atom |
| The oracle: the old Atom, to ask what it did | exists |
| The kernel | not yet |
| Everything after it | not yet |

## The order

| Step | Gives | Done when |
| --- | --- | --- |
| 1. Kernel | atoms, hierarchy, move, the seed, permissions, on a store in the process | the contract passes on it |
| 2. API and sign-in | an HTTP surface, sessions, failures with names | someone signs in and manages atoms with nothing else installed |
| 3. Types | a type makes its atoms keep its rules | an atom that breaks them is refused |
| 4. Registry | publishing and reading versions, keeping their files | the Flownet CLI publishes into Atom |
| 5. Gateway and hosting | addresses served by atoms; flows run inside the host, as a worker or as a process; triggers | a published flow opens at an address |
| 6. Orchestration | a run of a flow, where it waits and the signal it got, as atoms | a run goes on after a restart |
| 7. Interface | a shell; the rest is small applications made with Flownet | |

The same measurements are taken at the end of each step (`how-is-atom-built.md`).

## Related

- `contract/open-questions.md`: what has to be decided on the way
