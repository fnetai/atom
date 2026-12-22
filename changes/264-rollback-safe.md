Fixes: #264

- `avioos rollback --store` now stops avioos before it changes anything, also when the newer version keeps crashing and restarting; if it cannot, nothing is changed
- A profile that does not come back after a rollback no longer keeps the others from it, and `avioos rollback` names every profile that is stopped and what to do about it
- On Linux, `avioos stop`, `uninstall` and `rollback` now say so when they cannot find out whether avioos is running, instead of going on; without systemd, `avioos start` says what to run instead
