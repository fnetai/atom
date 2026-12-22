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
  secrets, Apple Developer ID code signing, notarization, and stapling, built-in public keys and
  Team ID, workflow enablement variables (DI6, DI7, DI11, DI12, DI15), and cutting beta
  and stable releases on the release trains (RT7 to RT10). Every step here is the repository
  owner's own manual work — never run by CI or an automated agent.

queries:
  # Questions
  - "How do I set up avioos release signing keys?"
  - "How do I configure GitHub environments for avioos releases?"
  - "How do I export a Developer ID certificate for GitHub Actions?"
  - "Which secrets do release.yml, dev-release.yml, and refresh-freshness.yml need?"
  - "How do I enable RELEASE_ENABLED, DEV_RELEASE_ENABLED, and FRESHNESS_ENABLED?"
  - "How do I cut a beta release of avioos?"
  - "How do I cut a stable release of avioos?"
  - "How many approvals does a release need?"
  - "release.yml is waiting for approval"
  - "When do nightly dev builds run?"
  - "Where is a release signed?"
  - "What does a failed install-check mean after a release?"
  - "Only install-check waits or failed. Do I run the release again?"
  - "How do I run the installation check again for a tag?"
  - "release.yml is queued and no Mac takes it"
  - "What do I do when the macOS lane is off?"

  # Noun/keyword phrases
  - "make-keys.ts"
  - "train.ts"
  - "sign-and-publish"
  - "dev-due.ts"
  - "release environment setup"
  - "AVIOOS_RELEASE_SIGNING_KEY"
  - "APPLE_DEVELOPER_ID_CERT_P12"
  - "RELEASE_ENABLED"
  - "RUNNER_MACOS"
  - "install-check.yml"
  - "Fixes: #"
  - "Patch: security"
  - "Patch: data-loss"
  - "release-blocker"
  - "--cleanup=verbatim"
  - "CHANGELOG.md"

  # Imperative/task forms
  - "Generate release signing keys for avioos"
  - "Upload avioos signing secrets to GitHub"
  - "Cut the first signed avioos release"
  - "Cut a beta release"
  - "Cut a stable release"
  - "Approve the release deployment"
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

# dev-release environment (nightly dev builds & dev fresh.json — strictly isolated from stable/beta, RT7)
gh secret set AVIOOS_DEV_SIGNING_KEY           -R fnetai/atom --env dev-release < "$KEYS_DIR/dev.key"
gh secret set AVIOOS_DEV_FRESHNESS_SIGNING_KEY -R fnetai/atom --env dev-release < "$KEYS_DIR/dev-freshness.key"
```

### 3b. Homebrew tap publishing token (`HOMEBREW_TAP_TOKEN`, DI11)

To let `release.yml`'s approved `sign-and-publish` job publish `Formula/avioos.rb` to `fnetai/homebrew-tap`, create a GitHub fine-grained personal access token scoped **strictly to `fnetai/homebrew-tap` alone** with `Contents: Read and write` (no access to `fnetai/atom` or any other repository), and upload it exclusively to the `release` environment:

```sh
gh secret set HOMEBREW_TAP_TOKEN -R fnetai/atom --env release
```

(When `HOMEBREW_TAP_TOKEN` is unset, `release.yml` skips tap publishing cleanly without failing the release.)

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

## 5. Commit the five public keys and Apple Team ID in a PR

Open a pull request updating:

1. `src/cli/keys.ts`: paste the five `BUILTIN_*_PUBLIC_KEY` constants printed in Step 1 (keep each `BUILTIN_*_KEY_GENERATION = 0`), and set `BUILTIN_APPLE_TEAM_ID` (and the matching `APPLE_TEAM_ID` in `install.sh`) from Step 4a (DI15). While `BUILTIN_APPLE_TEAM_ID` and `APPLE_TEAM_ID` remain empty (`""`), `stable`/`beta` bundle signature verification and `install.sh` intentionally fail closed.
2. `README.md`: publish the `BUILTIN_RELEASE_PUBLIC_KEY` under **Release verification keys & checksums (DI11)**.
3. *(DI15 macOS 26 icon packaging)* `packaging/macos/avioos.icon`, its `actool`-compiled `packaging/macos/Assets.car` (macOS 26 Light/Dark/Clear/Tinted Liquid Glass), and the fallback `packaging/macos/avioos.icns` are checked in; `scripts/release/build-macos-bundle.ts` bundles `Assets.car` and emits `CFBundleIconName` (`avioos`) in `Info.plist`. If you edit `packaging/macos/avioos.icon`, recompile `Assets.car` on macOS with Xcode 26+ before committing:
   ```sh
   mkdir -p /tmp/avioos-car
   xcrun actool packaging/macos/avioos.icon \
     --compile /tmp/avioos-car \
     --platform macosx \
     --minimum-deployment-target 26.0 \
     --target-device mac \
     --app-icon avioos \
     --optimization space \
     --output-partial-info-plist /tmp/avioos-car/partial.plist
   cp /tmp/avioos-car/Assets.car packaging/macos/Assets.car
   rm -rf /tmp/avioos-car
   ```

Queue that PR with `gh pr merge --auto --squash` and wait for it to land on `main` **before** enabling the workflows in Step 6.

---

## 6. Enable the release workflows

Once every environment, secret, and public key PR is in place, flip the three repository variables:

```sh
gh variable set RELEASE_ENABLED     -R fnetai/atom --body true
gh variable set DEV_RELEASE_ENABLED -R fnetai/atom --body true
gh variable set FRESHNESS_ENABLED   -R fnetai/atom --body true
```

### 6b. Where the Mac jobs run (`RUNNER_MACOS`, RT3)

The Mac jobs of `release.yml` (`build`, `sign-and-publish`, and `install-check.yml`, which it calls last) and `dev-release.yml` (`build`) run on fnetai's own macOS lane when the repository variable `RUNNER_MACOS` names it, and on GitHub's `macos-26` when it is not set. So whoever may change this variable decides which machine the signing keys enter.

**A Mac job stays "queued".** First see whether the lane is only busy: it runs the merge queue's Mac tests too. If it is off, the job does not move to GitHub by itself. Unset the variable, then cancel the run and run it again (a job that waits keeps the machine it asked for; that a second run reads the changed variable was not tried yet):

```sh
gh variable delete RUNNER_MACOS -R fnetai/atom
gh run list -R fnetai/atom -w release.yml --limit 1
gh run cancel <run id> -R fnetai/atom
gh run rerun <run id> -R fnetai/atom
```

Approve the `release` deployment again.

**Is it published already, and only `install-check` waits or failed?** Then do not run the release again: cancel it if it still waits, unset the variable if the lane is off, and start the check alone:

```sh
gh workflow run install-check.yml -R fnetai/atom -f tag=<tag>
```

Do the same by hand for a tag whose own `release.yml` has no `install-check` job yet (a stable cut from `v0.1.0-beta.9` or older).

For a dev build, cancel the run of `test.yml` and start a new one with `gh workflow run test.yml -R fnetai/atom --ref main`. While the variable is not set, the merge queue's Mac tests run on `macos-26` too. When the lane is back: `gh variable set RUNNER_MACOS -R fnetai/atom --body fnetai-macos-arm64`.

---

## 7. Clean up local copies

After confirming that `offline.key` (and encrypted backups of the remaining keys and `.p12`/`.p8` files) are safely stored offline, delete the temporary directory:

```sh
rm -rf "$KEYS_DIR"
```

---

## Cutting a beta or stable release (RT7 to RT10)

A beta or stable release asks for one approval: the `release` environment deployment of `release.yml`'s one job `sign-and-publish`, which signs, notarizes and publishes. It runs on fnetai's own macOS lane (`vars.RUNNER_MACOS`), in a VM made for that one job and destroyed after it, or on GitHub's `macos-26` when the variable is not set (6b). The Developer ID certificate, the notary key and the release keys enter that machine only after the approval. The container image follows without another approval, and then `install-check.yml`, which installs what was published as the README says. A red one takes nothing back. Look at which job failed first. `resolve`: the README's commands could not be read, or the release's `release.json` or the tap's formula is missing, wrong or could not be fetched; the other legs are then skipped. A leg that ran: read its failed step; most often a way the README names does not work for this release (install, start, update or remove), or the Homebrew tap was not updated. A leg that ended while it was still queued: no machine took it, and it says nothing about the release (6b).

Nightly `dev` builds run automatically from `test.yml` once a night (or via `workflow_dispatch` on `main`) when `main` passed the full suite and moved since the newest `dev-N` tag (`RT7`).

### Cutting a beta (`vMAJOR.MINOR.PATCH-beta.N`, RT8, RT10)

1. Run `bun scripts/release/train.ts --fold --version MAJOR.MINOR.PATCH-beta.N --out-notes release-notes.md` on a `release/MAJOR.MINOR.PATCH-beta.N` branch to fold all `changes/*.md` fragments into a new `## MAJOR.MINOR.PATCH-beta.N` section in `CHANGELOG.md` (merging `Fixes: #<issue>` lines in `FIXES_LINE_RE` form and deleting the consumed fragments), then open and queue that release-cut pull request.
2. Confirm `release-notes.md` begins with `## MAJOR.MINOR.PATCH-beta.N` (if cutting sooner than 7 days after the previous beta, ensure it includes a `Fixes: #<issue>` line — from the fragments or `--fixes`).
3. Tag that `main` commit with an annotated tag preserving `#` lines, push the tag, and approve the `release` environment deployment in GitHub Actions:
   ```sh
   git tag -a --cleanup=verbatim -F release-notes.md v0.2.0-beta.1
   git push origin v0.2.0-beta.1
   ```

### Cutting a stable release (`vMAJOR.MINOR.PATCH`, RT9, RT10)

1. Confirm no open issue is labelled `release-blocker` and that the newest beta was published at least 7 days ago (`published_at`).
2. Write the tag message beginning with `## MAJOR.MINOR.PATCH` followed by the beta sections since the last stable (for an urgent out-of-cadence fix descending from the last stable tag, include `Patch: security` or `Patch: data-loss`).
3. Tag the exact commit of the newest beta (or the hotfix commit for `Patch:`), push the tag, approve the `release` environment deployment, and follow up with a `release/MAJOR.MINOR.PATCH` pull request moving those beta sections under `## MAJOR.MINOR.PATCH` in `CHANGELOG.md`:
   ```sh
   git tag -a --cleanup=verbatim -F release-notes.md v0.2.0
   git push origin v0.2.0
   ```

## Related

- `../contract/the-distribution.md`: rules DI6, DI7, DI11, DI12, DI15
- `../contract/the-release-trains.md`: rules RT7 to RT10 (nightly dev, beta/stable trains, changelog notes)
- `scripts/release/make-keys.ts`, `scripts/release/dev-due.ts`, `scripts/release/train.ts`
- `.github/workflows/test.yml`, `.github/workflows/release.yml`, `.github/workflows/dev-release.yml`, `.github/workflows/refresh-freshness.yml`
