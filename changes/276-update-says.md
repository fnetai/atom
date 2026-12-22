Fixes: #276

- `avioos update` now says what it is doing while it works: that it looks for a newer version, which one it found, how far the download is, that it checks it and puts it in place, and which avioos it restarts. If one could not be restarted, it says so and what to run, and goes on with the others. With `--json` it says only the result, as before, and names such a profile in `not_restarted`.
