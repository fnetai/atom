Fixes: #256

- When avioos stops a flow, it now asks it to end first, so the flow can finish and end the programs it started. What is still there after ten seconds is ended
- On a Mac, avioos now has the time it needs to finish its work when it is stopped or restarted, in place of five seconds. If avioos already runs on your Mac, run `avioos start` once after this update
- Updating from Settings on a Mac no longer leaves avioos unreachable for some seconds and then ends it by force
- `avioos stop` and `avioos rollback --store` now wait until avioos has really stopped, and say so when that takes a while
