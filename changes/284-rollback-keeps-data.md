Fixes: #284

- `avioos rollback --store` now puts back an older copy of your data only where the older avioos cannot open the data you have. Before, it could put back a copy from an earlier update, and everything since then was lost.
