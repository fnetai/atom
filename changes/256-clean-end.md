Fixes: #256

- When avioos stops a flow, it now asks it to end first, so the flow can finish and end the programs it started. What is still there after ten seconds is ended
- avioos now has the time it needs to finish its work when it is stopped or restarted; on a Mac that was five seconds. If avioos already runs on your computer, run `avioos start` once after this update
- Updating avioos from its own page on a Mac no longer leaves it unreachable for some seconds and then ends it by force
- `avioos stop` and `avioos rollback --store` now wait until avioos has really stopped, and say so if it has not
- On Linux, `avioos start` now starts the version you just installed also when an older one is running, as it does on a Mac
