Fixes: #264

- `avioos rollback --store` now stops avioos before it changes anything, also when the newer version keeps crashing and restarting; if it cannot, nothing is changed
- After `avioos rollback --store`, avioos says which profiles are still stopped and how to start them
- On Linux, `avioos stop`, `uninstall` and `rollback` now say so when they cannot find out whether avioos is running, instead of going on
