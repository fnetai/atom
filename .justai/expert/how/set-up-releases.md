---
tags:
  - atom
  - distribution
  - releases
  - security
  - signing
  - checklist

summary: |
  Maintainer-only checklist for setting up avioos release signing keys, GitHub environments and
  secrets, Apple Developer ID code signing and notarization, built-in public keys, and workflow
  enablement variables (DI6, DI7, DI11, DI12). Every step here is the repository owner's own
  manual work — never run by CI or an automated agent.

queries:
  # Questions
  - "How do I set up avioos release signing keys?"
  - "How do I configure GitHub environments for avioos releases?"
  - "How do I export a Developer ID certificate for GitHub Actions?"
  - "Which secrets do release.yml, dev-release.yml, and refresh-freshness.yml need?"
  - "How do I enable RELEASE_ENABLED, DEV_RELEASE_ENABLED, and FRESHNESS_ENABLED?"

  # Noun/keyword phrases
  - "make-keys.ts"
  - "release environment setup"
  - "AVIOOS_RELEASE_SIGNING_KEY"
  - "APPLE_DEVELOPER_ID_CERT_P12"
  - "RELEASE_ENABLED"

  # Imperative/task forms
  - "Generate release signing keys for avioos"
  - "Upload avioos signing secrets to GitHub"
  - "Cut the first signed avioos release"
---

# Setting up avioos releases (maintainer checklist)

> **This checklist is the repository owner's own manual work.** Neither CI nor an automated
> agent generates real release keys, uploads GitHub secrets, exports Apple certificates, or
> enables release workflows. Run every command below on your own trusted machine.

## Prerequisites

- `bun` (version in `.bun-version`) and `gh` authenticated with repository admin scope on `fnetai/atom`.
- An Apple Developer ID Application certificate installed in your macOS login keychain, plus an App Store Connect API key (for `xcrun notarytool`).
- An offline encrypted backup location (password manager vault or hardware-encrypted drive) for the offline rotation root key (`offline.key`) and recovery copies.

---

## 1. Generate the five Ed25519 signing keys

Choose a new, empty private directory outside any git repository:

```sh
KEYS_DIR="$HOME/avioos-release-keys"
bun scripts/release/make-keys.ts "$KEYS_DIR"
```

This creates `$KEYS_DIR` (`0700`) with five `0600` private key files and prints **only** the five public keys (never the private keys):

| File | Purpose | Where the private key goes |
| --- | --- | --- |
| `release.key` | Signs `stable` and `beta` `release.json` | GitHub environment `release` (`AVIOOS_RELEASE_SIGNING_KEY`) |
| `freshness.key` | Signs `stable` and `beta` `fresh.json` | GitHub environments `release` and `freshness` (`AVIOOS_FRESHNESS_SIGNING_KEY`) |
| `dev.key` | Signs `dev` `release.json` | GitHub environment `dev-release` (`AVIOOS_DEV_SIGNING_KEY`) |
| `dev-freshness.key` | Signs `dev` `fresh.json` | GitHub environment `dev-release` (`AVIOOS_DEV_FRESHNESS_SIGNING_KEY`) |
| `offline.key` | Root key for offline key rotation (`DI7`) | **Offline cold storage ONLY — NEVER upload to GitHub** |

Save the printed public keys for Step 5, and move `offline.key` immediately to offline cold storage.

---

## 2. Create the three GitHub environments

Look up your numeric GitHub user ID so `release` requires your explicit approval before any job that signs a program can read secrets:

```sh
REVIEWER_ID="$(gh api user --jq '.id')"
```

Create `release` (required reviewer; restricted to `v*` release tags):

```sh
gh api --method PUT repos/fnetai/atom/environments/release \
  --input - <<EOF
{
  "reviewers": [{ "type": "User", "id": ${REVIEWER_ID} }],
  "deployment_branch_policy": {
    "protected_branches": false,
    "custom_branch_policies": true
  }
}
EOF

gh api --method POST repos/fnetai/atom/environments/release/deployment-branch-policies \
  -f name="v*" -f type="tag"
```

Create `freshness` (restricted to `main` for `stable`/`beta` `fresh.json` re-signing; **no required reviewer**). The scheduled re-signing runs every two days, so a reviewer would have to approve it every two days or `fresh.json` would expire. A reviewer is not needed here: the freshness key names no program and can make no other `release.json` be taken (DI6). The worst its theft allows is a freeze: holding programs on an older release that the release key did sign. It can never make a program take one the release key did not sign. The `release` environment, which holds the program-signing key, keeps its required reviewer.

```sh
gh api --method PUT repos/fnetai/atom/environments/freshness \
  --input - <<EOF
{
  "deployment_branch_policy": {
    "protected_branches": false,
    "custom_branch_policies": true
  }
}
EOF

gh api --method POST repos/fnetai/atom/environments/freshness/deployment-branch-policies \
  -f name="main" -f type="branch"
```

Create `dev-release` (restricted to `main`; holds **only** `dev` keys, never `stable`/`beta` or Apple keys):

```sh
gh api --method PUT repos/fnetai/atom/environments/dev-release \
  --input - <<EOF
{
  "deployment_branch_policy": {
    "protected_branches": false,
    "custom_branch_policies": true
  }
}
EOF

gh api --method POST repos/fnetai/atom/environments/dev-release/deployment-branch-policies \
  -f name="main" -f type="branch"
```

---

## 3. Upload the Ed25519 signing secrets

Upload each private key strictly into its own environment (never upload `offline.key`):

```sh
# release environment (stable & beta)
gh secret set AVIOOS_RELEASE_SIGNING_KEY   -R fnetai/atom --env release     < "$KEYS_DIR/release.key"
gh secret set AVIOOS_FRESHNESS_SIGNING_KEY -R fnetai/atom --env release     < "$KEYS_DIR/freshness.key"

# freshness environment (scheduled stable & beta fresh.json re-signing)
gh secret set AVIOOS_FRESHNESS_SIGNING_KEY -R fnetai/atom --env freshness   < "$KEYS_DIR/freshness.key"

# dev-release environment (main merges & dev fresh.json — strictly isolated from stable/beta)
gh secret set AVIOOS_DEV_SIGNING_KEY           -R fnetai/atom --env dev-release < "$KEYS_DIR/dev.key"
gh secret set AVIOOS_DEV_FRESHNESS_SIGNING_KEY -R fnetai/atom --env dev-release < "$KEYS_DIR/dev-freshness.key"
```

---

## 4. Export Apple Developer ID certificate and App Store Connect API key

All six Apple secrets live in the `release` environment **only** (never in `dev-release` or `freshness`).

### 4a. Export the Developer ID Application certificate to `.p12`

1. Find your exact signing identity name:
   ```sh
   security find-identity -v -p codesigning
   ```
   Copy the full string, e.g. `Developer ID Application: Example Name (TEAMID1234)`.
2. In **Keychain Access** → **login** → **My Certificates**, select your `Developer ID Application: ...` certificate (with its private key underneath), choose **File → Export Items…**, save as `dev-id.p12` with a strong export password (keep the file inside `$KEYS_DIR` with `chmod 600`).
3. Base64-encode the `.p12` into a `0600` file and upload the three certificate secrets:
   ```sh
   (umask 077 && base64 < "$KEYS_DIR/dev-id.p12" | tr -d '\n' > "$KEYS_DIR/dev-id.p12.b64")
   gh secret set APPLE_DEVELOPER_ID_CERT_P12      -R fnetai/atom --env release < "$KEYS_DIR/dev-id.p12.b64"
   gh secret set APPLE_DEVELOPER_ID_CERT_PASSWORD -R fnetai/atom --env release
   gh secret set APPLE_DEVELOPER_ID_IDENTITY      -R fnetai/atom --env release
   ```
   (For the last two commands, `gh secret set` reads the secret value interactively without echoing it into shell history.)

### 4b. Create an App Store Connect API key for `notarytool`

1. In App Store Connect → **Users and Access** → **Integrations** → **App Store Connect API** → **Team Keys**, create a new key with the **Developer** (or **App Manager**) role.
2. Note the **Issuer ID** (UUID) and **Key ID**, and download the one-time `AuthKey_<KEY_ID>.p8` file into `$KEYS_DIR` (`chmod 600`).
3. Upload the three notarization secrets into `release`:
   ```sh
   gh secret set APPLE_NOTARY_KEY_ID      -R fnetai/atom --env release
   gh secret set APPLE_NOTARY_ISSUER_ID   -R fnetai/atom --env release
   gh secret set APPLE_NOTARY_PRIVATE_KEY -R fnetai/atom --env release < "$KEYS_DIR/AuthKey_<KEY_ID>.p8"
   ```

---

## 5. Commit the five public keys in a PR

Open a pull request updating:

1. `src/cli/keys.ts`: paste the five `BUILTIN_*_PUBLIC_KEY` constants printed in Step 1 (keep each `BUILTIN_*_KEY_GENERATION = 0`).
2. `README.md`: publish the `BUILTIN_RELEASE_PUBLIC_KEY` under **Release verification keys & checksums (DI11)**.

Wait for CI to pass and merge that PR to `main` **before** enabling the workflows in Step 6.

---

## 6. Enable the release workflows

Once every environment, secret, and public key PR is in place, flip the three repository variables:

```sh
gh variable set RELEASE_ENABLED     -R fnetai/atom --body true
gh variable set DEV_RELEASE_ENABLED -R fnetai/atom --body true
gh variable set FRESHNESS_ENABLED   -R fnetai/atom --body true
```

To cut the first release (e.g. `v0.1.0-beta.1` or `v0.1.0`), push an annotated tag from `main` and approve the pending `release` environment deployment in GitHub Actions:

```sh
git tag -a v0.1.0-beta.1 -m "First beta release of avioos."
git push origin v0.1.0-beta.1
```

---

## 7. Clean up local copies

After confirming that `offline.key` (and encrypted backups of the remaining keys and `.p12`/`.p8` files) are safely stored offline, delete the temporary directory:

```sh
rm -rf "$KEYS_DIR"
```

## Related

- `../contract/the-distribution.md`: rules DI6, DI7, DI11, DI12
- `scripts/release/make-keys.ts`: the key generator script
- `.github/workflows/release.yml`, `.github/workflows/dev-release.yml`, `.github/workflows/refresh-freshness.yml`
