Fixes: #284

- `avioos rollback --store` now puts back an older copy of your data only where the older avioos cannot open the data you have. Before, it could put back a copy from an earlier update, and everything since then was lost. It stops every avioos first, tells you what happens to the data of each before you agree, and changes nothing when it is in doubt. This holds from this version on: if you go back to beta.9, do not run `avioos rollback --store` there.
- After `avioos rollback`, every avioos that is off is now named, and one that the newer version could not start any more is started again.
