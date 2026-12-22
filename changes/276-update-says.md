Fixes: #276

- `avioos update` now says what it is doing while it works: that it looks for a newer version, which one it found, how far the download is, that it checks it and puts it in place, and which avioos it restarts. If one does not start again, it says so and what to run. With `--json` the output is as before.
