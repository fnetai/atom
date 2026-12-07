# Failures

Every failure has a name. Nothing fails by answering `null`, and nothing fails without
saying which rule was broken.

| Name | When | Rule |
| --- | --- | --- |
| `atom.not_found` | a change to an atom that is not there | R9 |
| `atom.parent_not_found` | a parent that is not there | H1, H10 |
| `atom.name_taken` | a name that a sibling has | H2, H9, H13 |
| `atom.name_required` | a doc without a name | R3 |
| `atom.type_required` | a doc without a type | R3 |
| `atom.cycle` | a move under itself | H11 |
| `permission.unknown` | a permission that does not exist | P8 |

A read of something that is not there is `null`: that is an answer, not a failure.

The list grows with the kernel (not permitted, a type that refuses its atom, a store that
is too new). A name, once given, is not reused for something else.
