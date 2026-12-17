# Changelog

Changes to avioos written for people as each change is made (RT10).
At each beta, the lines under `## Unreleased` move under `## <beta>`; at each stable release, the beta sections since the last stable move under `## <stable>`.

## Unreleased

- Agents using `avioos mcp` can now create, update, move, and delete atoms (within your permissions and outside protected system folders) as well as discover (`flow_list`) and run (`flow_run`) published flows they are allowed to open.
- macOS app bundle (`avioos.app`): avioos on macOS now installs into `~/Applications/avioos.app` (with `~/.local/bin/avioos` linked to it), signs, notarizes, and staples the bundle, adds `AssociatedBundleIdentifiers` so System Settings → General → Login Items & Extensions shows "avioos" with its icon instead of the developer's name, updates and rolls back the bundle atomically while keeping code signatures valid, and opens or offers to start avioos when clicked in Finder or Spotlight. Existing `0.1.0-beta.*` installations on macOS and Linux re-run `install.sh` once to switch to the bundle release format.

## 0.1.0-beta.2

Fixes: #137

- Setting up avioos needs no code to copy any more. `avioos start` opens your browser to make avioos yours, with Touch ID (a passkey) or a password if you prefer.
- If you ever lose your way in, `avioos recover` gets you back in from your Mac, and shows what else can still sign in so you can remove it.
- On a server, `avioos setup` sets avioos up at the terminal.
- The command line and agents are let in by approving them in your browser, with only what they need (`avioos login`, `avioos key create`). You › Signing in shows your passkeys, password and keys, and lets you remove them.
- Agents can read your atoms through `avioos mcp` (read only for now).
- avioos is called avioos on every screen. The one-line installer finds the newest beta, and `avioos start` says what to do next.
- A release offered without proof that it is still the newest now says so.
- `avioos serve --profile` runs that profile, and a profile whose folder path is too long for its socket is refused when it is made.
- Release files carry GitHub's build attestations, so you can check where a program was built (`gh attestation verify`).
