Fixes: #284

- `avioos rollback --store` now puts back an older copy of your data only where the older avioos cannot open the data you have, and only a copy that it named before you agreed. Before, it could put back a copy from an earlier update, and everything since then was lost. This holds from this version on: if you go back to beta.9, do not run `avioos rollback --store` there.
