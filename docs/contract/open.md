# Open

Not decided. Each is settled in this folder, as rules, before code is written for it.

| Question | Known so far |
| --- | --- |
| What does a type make its atoms keep? | The seed says it as data: `doc.paths` (fields and references), `config.validations` (which types may be a child or a parent, how many there may be), `extends`. The old Atom never checks any of it; only its snapshot tool reads `paths`. This is designed, not carried over. |
| Can the type of an atom change? | The old Atom lets `doc.type` change like any field. |
| Is a urn unique? | In the seed every urn is. The old schema had a unique index on it and dropped it. |
| In what order does a list come, and in what portions? | The old API has no order and no limit. |
| What does an id look like? | The old ids are 8 characters, made from a counter and a secret, so they differ from one installation to the next. R4 says only what an id has to do. |
| What happens to a seed atom that someone changed, when a newer seed is loaded? | The old tool overwrites it. |
| Is there a history of an atom? | The old schema had a history table and removed it. |
| Search | The old API has a where-language over name, type, id and path. Nothing over the content of a doc. |
| Who is the creator of the seed atoms? | The old tool sets `created_by` to root after loading. |
| What does Atom ask of a flow it runs? | How it is started, how it says it is alive, how it is called inside the host, as a worker, as a process. With the Flownet side. |
