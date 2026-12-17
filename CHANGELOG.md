# Changelog

Changes to avioos written for people as each change is made (RT10).
At each beta, the lines under `## Unreleased` move under `## <beta>`; at each stable release, the beta sections since the last stable move under `## <stable>`.

## Unreleased

- First-run owner experience: `avioos start` and `avioos open` now open a one-time browser welcome link to make avioos yours with a passkey first (or a password), `avioos setup` sets up a server at its terminal, `avioos recover` lets an administrator back in from the machine while showing every other way in that stays and leaving a recovery notice, `avioos login` and `avioos key create|list|revoke` are approved in the browser with a code and least-needed permissions, and `You › Signing in` lets you manage your passkeys, password, and keys.
- Tiered CI checks and release trains: fast pull-request checks, full-suite merge queue, nightly dev builds, and cadence-checked beta and stable releases.
