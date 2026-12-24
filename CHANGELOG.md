# Changelog

Changes to avioos written for people as each change is made (RT10).
Each user-visible pull request adds a fragment file under `changes/` (never editing this file directly).
At each beta, `scripts/release/train.ts --fold` folds `changes/*.md` under `## <beta>` and removes the consumed fragments; at each stable release, the beta sections since the last stable move under `## <stable>`.

## 0.1.0-beta.11

Fixes: #285, #297

- This version is about Atoms: finding, reading and writing what you keep. Home and You are new too, and there is a page for Settings.
- Before you update, save the files you are editing. After the update a file that is still open in an old page can no longer be saved, and avioos may close it. Then reload every avioos page that is still open in a browser; until you do, it may say that avioos can't be reached.
- After the update, run `avioos start` once if you use the install command or Homebrew: only then does the new version run. On a Mac, run it also after `avioos update` or an update from avioos's own page, so that avioos gets the few seconds more it now needs to stop. With several profiles, run it for each: `avioos start --profile <name>`. An avioos that you run yourself with `avioos serve`: stop it and start it again.
- If you come from beta.8 or older, read the notes of beta.9 first: they say what else to do.
- The first start after this update brings your data to a new format. Before that, avioos keeps a copy of your data as it was, beside it (`atom.db.format-13.copy` if you come from beta.9 or beta.10). It needs about as much free disk space as your data. If there is not enough, your data stays as it was, but avioos does not start: make room, then run `avioos start`. The copy holds all your data: keep it safe, and delete it when you no longer want to go back.
- On PostgreSQL avioos makes no copy. Stop every avioos that uses the database, back up the database, then start the new version with `AVIOOS_UPGRADE_COPY=13` in its environment (`11` if you come from beta.8 or older). Without it, avioos does not start. An older avioos no longer works with the database after that: update them all.
- beta.10 and older cannot open the new format. To go back after `avioos update`, or after an update from its own page, use `avioos rollback --store`. It does this for every profile on this computer, asks you first, and puts back the copy from before the update; what you changed since then is lost. On PostgreSQL, put back your own backup before you start the older version. If you updated with the install command, do not use `avioos rollback`: it may take you to a version from longer ago. With Homebrew and in the container it does not work; there, back up your data before you update.
- Atoms now has four views on a computer and a tablet: Explorer (the folders on the left, what you choose on the right), Columns, List and Tiles. avioos remembers which one you use. In Explorer you walk through a folder with the arrow keys and read one file after the other. A phone has a view of its own; under a file you go to the one before or after it with one tap.
- A file now opens for reading. Press Edit to change it and Done to go back to reading. avioos's own editor no longer asks you to allow it first; apps from others still ask.
- Markdown, text, JSON and YAML now open in one editor instead of four. The app you chose for a kind of file stays. If an administrator had turned one of the four off, the new editor is off for all four kinds until an administrator turns it on again (over the API; the log of avioos says how). If one of the four was allowed to do less, the new editor may do no more than that.
- What you type in avioos's own editor and have not saved is kept as a draft, for you alone, also when you close the page or avioos restarts. You find the latest ones in Home, and each one beside its file. A draft can have up to 1 MB of text, and you can have 50 of them. Beyond that the editor tells you that it keeps no draft; saving still works.
- From this version on, when a page is older than avioos and needs a part it does not have, it says that avioos was updated and offers Reload. Before it reloads, it keeps what you typed in avioos's own editor. If it cannot, it does not reload, and asks you to save or copy your text first.
- You can now make files yourself: New, then New file. The end of the name decides the kind, such as `.md` for Markdown.
- What you do most with an atom is now in one menu: click it with the right button, hold it on a touch screen, or press its "…". New are Duplicate and Copy link. You can also choose several atoms at once.
- What you delete in Atoms now goes to the Bin and stays there for 30 days. The key is `⌘⌫` on a Mac and `Delete` elsewhere. You can undo it at once, and it is shared as before. If you put it back later from the Bin, what you had shared by itself is no longer shared: only the owner of the folder it goes to and the administrators can see it, until it is shared again. In a shared folder, what was not shared by itself is seen again by everyone who can see that folder. What was in someone else's folder goes to that person's Bin.
- If the Bin cannot take something, because it is too large or the Bin is full, avioos says so and asks before it deletes it for good. If you chose several, those stay where they are, and avioos names them.
- Home now begins with what matters today: what waits for your answer, what you opened or worked on last (Carry on), and what your agents did while you were away.
- You now answers four questions: who you are, where you are signed in, who works for you, and what you share and with whom. Updates, notifications, storage, the list of apps and the keys for programs (under Advanced) are in Settings. "Show system atoms" is in the "…" of Atoms.
- Where you are signed in, each new sign-in shows its browser and the kind of device, where the browser tells it. Those from before this update say "A browser".
- Security: each time you open something in an app, the app now runs in a frame of its own. Before, an app installed from someone else could, in rare cases, get at what you opened after it. If you installed apps from others, update soon.
- AI agents connected over MCP can now copy an atom with everything in it (`atom_copy`, up to 1,000 atoms or 16 MB). What they delete goes to the Bin; if the Bin cannot take it, it is not deleted. They may ask 120 times a minute instead of 60, and when they ask too often they are told how long to wait.
- A program that deletes over the API with your key also moves things to the Bin, but what the Bin cannot take is deleted for good, without a question. With `?bin=required` it is refused instead.
- When a flow is stopped or ends, avioos now also ends the programs it left in the background, and after a crash it clears them away at the next start. If a flow of yours starts a program that is meant to go on after it, start that program outside avioos. `avioos status` says so where avioos cannot keep track of all of them.
- Over the API, administrators can now see which programs a running flow started and how much memory they use, and, signed in with a browser, end a flow with all of them. Activity does not show this yet.
- `avioos rollback` started from inside an avioos that it would have to stop now refuses at once, before anything is changed. With `--store --yes --json` it names each profile whose data it put back, and from when the copy is.

## 0.1.0-beta.10

Fixes: #272, #276, #277, #284

- If you come from beta.9, there is nothing special to do before or after this update: your data keeps its format. If you come from beta.8 or older, read the notes of beta.9 first: they say what to do.
- `avioos update` now says what it is doing while it works: that it looks for a newer version, which one it found, how far the download is (in a terminal), that it checks it and puts it in place, and which avioos it restarts. If your computer refuses to restart one, it says so and what to run, and goes on with the others. With `--json` it says only the result, as before, and names in `not_restarted` each profile that could not be restarted, or of which the computer does not say whether it runs.
- If you update to this version with `avioos update`, the avioos you have now still does the work, so you see almost nothing until it is done. From the next `avioos update` on, you see each step. An update from avioos's own page looks as it did before.
- An avioos that you run yourself with `avioos serve` is not restarted by `avioos update`, as before, and is not named by it: stop it and start it again.
- `avioos rollback` now says what it is doing while it works: that it checks the version that was there before, which one it goes back to, which avioos it stops or restarts and how long that can take, and what it starts again. With `--store` it also says whose data it puts back and from when that copy is.
- `avioos rollback --store` now puts back an older copy of your data only where the older avioos cannot open the data you have. Before, it could put back a copy from an earlier update, and everything since then was lost. It tells you what happens to the data of each avioos before you agree, stops all of them before it decides, and never puts a copy back when it is in doubt. This holds from this version on: if you go back to beta.9, do not run `avioos rollback --store` there.
- After `avioos rollback`, every avioos that is off and has data is now named, and one that the newer version could not start any more is started again if the older version can open its data. An avioos that you run yourself with `avioos serve` is left running, and that is said: stop it and start it again. If `--store` would have to replace its data, nothing is changed, and you are asked to stop it first.
- The install command now says what it does and, in a terminal, shows how far the download is. A download that no longer moves is given up after 30 seconds instead of hanging; nothing is installed then, and you can try again.
- In the container, avioos now clears away what is left of a program that a flow started in the background, once that program has ended. Before, these leftovers (ended programs that still stand in the list of processes) stayed until the container was started again. A program that still runs is not ended by this.
- On Linux, `avioos status` now says so when the computer does not let avioos keep track of the programs that flows leave in the background.

## 0.1.0-beta.9

Fixes: #162, #193, #256, #261, #264

- After this update, run `avioos start` once (for each profile: `avioos start --profile <name>`), so that avioos gets the time it needs to finish its work when it is stopped or restarted. On a Mac that was five seconds.
- The first start after this update brings your data to a new format. Before that, avioos keeps a copy of your data as it was, beside it. On PostgreSQL avioos makes no copy: back up the database first, then start avioos with `AVIOOS_UPGRADE_COPY=11` in its environment. Without it, avioos does not start.
- avioos beta.8 and older cannot open the new format. To go back after `avioos update`, or after an update from its own page, use `avioos rollback --store`: it puts back the copy from before the update, and what you changed since then is lost. If you updated with the install command, with Homebrew or in the container, `avioos rollback` cannot bring you back; there, back up your data before you update.
- If you run the container: start it again with the command in the README, which now has `--stop-timeout 60`, so that avioos has the time to finish when it is stopped. To update it: pull, stop it, and run it again.
- avioos can now be installed with Homebrew on macOS 26 or later (Apple silicon) and Linux: `brew install fnetai/tap/avioos`. To update: `brew upgrade avioos`, then `avioos start`; avioos now tells you both.
- avioos can now keep text files as atoms: Markdown, plain text, JSON and YAML, up to 1 MB each. What is saved is kept exactly, byte for byte. For now, files are made by your agents and programs; in avioos you open, read and edit them.
- Text, JSON and YAML files open in editors that come with avioos (`@avioos/text`, `@avioos/json`, `@avioos/yaml`). Nothing has to be installed. The first time, avioos asks whether the editor may read and change the file.
- Markdown files open in an editor of their own (`@avioos/markdown`): write and see the page beside it (on a phone, one at a time), and edit the fields at the top as a form. If the file changed elsewhere meanwhile, you are told before anything is saved, and you decide which text stays.
- The fields at the top of a Markdown note (its frontmatter) can be searched, and a mistake in them never stops you from saving. JSON and YAML files tell you when there is a mistake in them. A JSON or YAML file can also have a schema; then only text that fits it is saved.
- Search finds text inside your files (the first 64 KB of each), and still shows only what you may see.
- AI agents and other programs connected over MCP can now read, write, list and search the files you keep in avioos (not the files on your computer) with four new tools (`file_read`, `file_write`, `tree` and `grep`), within the permissions, places and approvals you gave them.
- When an administrator lets a built-in app do less than it asks for (through the API for now), that choice stays when avioos is updated or rolled back, and anything new the app asks for stays off until an administrator allows it.
- What Atoms shows about an atom is now in two parts: its Content (what you can edit, and "Show source") and its Info (kind, path, who made and changed it, also which agent, owner, permissions in plain words, and the technical details).
- The folders avioos keeps for itself no longer stand among your atoms. Press `⌘⇧.` on a Mac, use the More menu of Atoms, or turn on You › Preferences › Show system atoms to see them. An administrator now finds the notice of a new version at the end of You; in Atoms it shows only together with the system folders.
- With the system folders shown, protected ones such as the vault have a lock and the word "Protected" instead of looking empty. Administrators can open the vault, the agents and the held requests there, see what is in them, and go on to where they are handled.
- Vault no longer has a row of its own in Atoms. Administrators find it with the search (`⌘K`), or at `system/vault` when the system folders are shown.
- When avioos stops a flow, it now asks it to end first, so the flow can finish and end the programs it started. What is still there after ten seconds is ended.
- Updating avioos from its own page on a Mac no longer ends it by force after some seconds.
- `avioos stop` and `avioos rollback --store` now wait until avioos has really stopped, and say so if it has not.
- `avioos rollback --store` now stops avioos before it changes anything, also when the newer version keeps crashing and restarting; if it cannot, nothing is changed.
- If one profile does not start again after a rollback, the others still do, and `avioos rollback` names every profile that is stopped and what to do about it.
- On Linux, `avioos start` now starts the version you just installed also when an older one is running, as it does on a Mac.
- On Linux, `avioos stop`, `uninstall` and `rollback` now say so when they cannot find out whether avioos is running, instead of going on; without systemd, `avioos start` says what to run instead.
- The `⌘K` search box keeps what is highlighted when a slower item appears in the list; before, the highlight could jump to another item just before Enter, which then opened the wrong place.
- Search no longer lists the system's own entries whose names are only ids, so administrators see no raw ids in `⌘K`.
- On a phone, red buttons such as Remove no longer run over their border.
- What a flow leaves behind in its own working folder is now removed also where the flow made it read-only.

## 0.1.0-beta.8

Fixes: #221, #222, #223, #226

- Mac test runs now use test-only bundle identifiers for every temporary `.app` bundle, unregister temp bundles before removal, and verify via `scripts/macos/clean-launchservices.ts --check` at the end of preflight that no stale `com.avioos.avioos*` LaunchServices registrations remain.
- Releases now publish `install.sh` at the version-less channel pointer address (`releases/download/beta/install.sh` and `releases/download/stable/install.sh`) while `install.sh` continues to resolve and verify a pinned versioned release, and the README now provides one paste-able install command per published platform along with check, start, update, and uninstall steps.
- Stable and beta releases now render `Formula/avioos.rb` (macOS Apple silicon and Linux x64/arm64) and publish it to `fnetai/homebrew-tap` from the approved `release` environment (never overwriting a published stable formula with a beta), and Homebrew-installed `avioos` instances tell administrators in both `avioos update` and the shell's update notice to run `brew upgrade avioos`.
- macOS Homebrew uninstalls (`avioos uninstall`) now unregister `avioos.app` and its notification helper from LaunchServices so no stale registrations remain after `brew uninstall avioos`.

## 0.1.0-beta.7

Fixes: #188, #190, #191, #200, #201, #202, #203, #204, #205, #206, #207, #208

- On a Mac, installing, updating, or rolling back avioos now registers both `avioos.app` and its notification helper with macOS so notifications work right away, and if macOS can’t turn notifications on, **You › Notifications** and **Waiting** now explain why instead of quietly turning the switch back off.
- An active administrator's key naming `flow.run` (never an agent key) can now inspect and send keyed messages to address-begun runs via `GET /api/v1/runs/<id>` and `POST /api/v1/runs/<id>/message`, matching trigger-begun runs and run cancellation while keeping scoped tokens without `address.open` or `flow.run` strictly refused (`404`).
- Reading multiline atoms and flow outputs over MCP now preserves real newlines and tabs instead of replacing them with `␊` / `␉`, so updating an atom read over MCP no longer corrupts its text while dangerous control, BiDi, and Unicode Tag characters remain neutralized.
- `avioos mcp` now recovers automatically when an idle MCP session expires (or the server restarts) by re-initializing the session, restoring active resource subscriptions, and retrying the failed call once instead of returning `HTTP 404` / `HTTP 400`.
- **Waiting** now shows a quiet dismissible hint on a Mac when items are waiting and notifications are off — linking to **You › Notifications** when turned off in avioos, or pointing to **System Settings › Notifications** when denied by macOS.
- Daily profile logs (`avioos logs`) now record metadata-only operational events (registry version changes, trigger changes, agent and key lifecycle, flow process start/stop/eviction, and updates/rollbacks — IDs, versions, and reasons only, never secrets or user-authored names), rolling over daily at UTC midnight without restarting.
- You can now bind, change the pinned version of, and unbind a secret directly from **System › Vault**, stopping a runnable package version now asks for confirmation first, and `PUT …/<version>/runs` now preserves existing ask-role mappings when `roles` or `direct` is omitted (matching `secrets`; pass `roles: {}` or `direct: false` to clear them).
- CLI browser-approval commands (`avioos login`, `avioos key create`, `avioos agent create`) now always print the verification code to `stderr` even when `stderr` is not a TTY, `avioos key create` prints its human notice to `stderr` and only the key to `stdout`, `--help` / `-h` on any subcommand prints help without contacting the server, and `avioos key list` no longer opens a browser approval unless explicitly asked with `--approve` (or `--password`).
- In **Activity › Triggers**, administrators can now pause, resume, or remove a trigger (with confirmation) right from its detail view, see up to 10 recent runs per trigger, see live finished or cancelled run status instead of a stale "Waiting" label, and read **Latest** instead of `*`; **Activity › Processes** now shows clearer **Running** / **Idle** status lines and active slot counts (`0 / 16 active`).
- In **Activity › Runs**, administrators can now inspect bounded, redacted **Input** (request, trigger, parameters, and message) and **Result** previews on a run's detail view, with sensitive credential fields hidden and large payloads clipped cleanly.

## 0.1.0-beta.6

Fixes: #160, #161

- Confirmation sheets whose action removes, deletes, or stops something now always open with focus on **Cancel** and ignore **Enter**, and removing a key in **You** or **You › Agents** now asks for confirmation first.
- The package registry now accepts only `bun` and `rust` runtimes (an omitted `runtime` means `bun`), refusing `node` and other runtimes with `422 registry.runtime_unsupported` and a hint to rebuild on Bun.
- On a Mac, avioos can now show a quiet native notification (`"1 request is waiting"` / `"N requests are waiting"`, with no agent, flow, or atom names on the lock screen) whenever a request waits for your local profile — clicking it opens **Waiting**, and you can turn notifications on or off anytime in **You › Notifications**.
- You can now create, edit, extend, stop, start, and remove your AI agents right in **You › Agents** — with plain-English permissions and "Asks you first" switches, a 7-day expiring reminder with **Extend**, a one-time key reveal that clears itself automatically and copies MCP host settings without the key, and **Stop all agents** from both **You › Agents** and `⌘K`. **Activity › Agents** now shows each agent's 30-day changes with one-click **Put back**, its requests, and a quiet count of approximate reads.
- avioos now keeps a 30-day trail of what each agent changed (up to 10,000 changes and 256 MiB per person) together with approximate daily read counts, so you can see each agent's recent changes, requests, and approximate reads in Activity and put an atom back as it was before an agent's update whenever nobody else changed it since. Creating an agent can also create its first key in the same confirmation step.
- Agent actions held for your approval (by default every delete, move, flow run, and write outside your own atoms) now appear live in **Waiting** and on **Home** in avioos's own words alongside flow asks: open a request to see what it would touch, read the agent's note apart from avioos's summary, confirm deletes in one press with a passkey (or with your password), decline one request or all waiting requests from a busy agent at once, or stop the agent right from the request.
- You can now create an agent from the command line with browser approval (`avioos agent create <name>`), print pasteable MCP host settings without exposing its key (`avioos agent connect <name> --host generic|claude-desktop|claude-code`), and connect a host as that agent (`avioos mcp --agent <name>`). Approving a key for a program now notes plainly that it is not an agent, and each agent is held to 120 calls a minute (240 across all of your agents) across the API, MCP, and gateway together, shared across PostgreSQL replicas.
- Flows in a cluster can now run in a separate `avioos runner` service (`AVIOOS_FLOW_RUNNER` and `AVIOOS_RUNNER_SECRET_FILE`) with no database, installation-key, or storage credentials in its process or container, keeping live runner processes visible in Activity and draining in-flight runs cleanly on stop.
- Published version archives can now live on a shared volume, an S3-compatible bucket, or a workload-identity HTTPS store (with `avioos export` and `avioos import --archives` moving them too). In containers and behind load balancers, avioos now drains open requests cleanly on stop, keeps live updates and MCP streams open with heartbeats every 20 seconds, accepts IPv4 and IPv6 proxy subnets in `AVIOOS_FRONT` while keeping setup and welcome links strictly on this machine, accepts read-only mounted secret files, and lets the same container image run `avioos serve`, `runner`, `export`, or `import`.
- avioos can now run on PostgreSQL 16+ across multiple replicas with coordinated startup upgrades (`AVIOOS_UPGRADE_COPY`), shared sign-in/approval/MCP sessions, cluster-wide Activity process visibility, `/health/live` and `/health/ready` probes, and SQLite-to-PostgreSQL store migration via `avioos export` and `avioos import`.
- `avioos export` and `avioos import` move an avioos store out as a verified snapshot and back into an empty store, keeping atom IDs and leaving secrets, sessions, and recovery records out (`--archives` moves published version archives alongside it).
- An AI agent can be someone of its own in avioos, under you: you make it, say what it may do and where, give it its own keys, and stop one agent or all of them at once. An agent never does more than you may, is never an administrator, and what it changes is recorded as your agent's, not as you.
- The avioos program's size grew (about 146 MB on a Mac and 163 MB on Linux x64, up from 91 MB and 111 MB) because it now carries the Bun 1.5.0 runtime, which alone is about 139 MB; avioos's own code grew by only a few megabytes.

## 0.1.0-beta.5

Fixes: #152

- The one-line installer installs avioos on a Mac again: 0.1.0-beta.4 refused every Mac install. avioos on a Mac can now also check and apply its own updates.
- A release asks its maintainer for one approval, not one per step.

## 0.1.0-beta.4

Fixes: #137

(0.1.0-beta.2 and 0.1.0-beta.3 were tagged but never published. Everything they had is here.)

- avioos runs on macOS 26 (Tahoe) or later, on Macs with Apple silicon.
- Setting up avioos needs no code to copy any more. `avioos start` opens your browser to make avioos yours, with Touch ID (a passkey) or a password if you prefer.
- If you ever lose your way in, `avioos recover` gets you back in from your Mac, and shows what else can still sign in so you can remove it.
- On a server, `avioos setup` sets avioos up at the terminal.
- The command line and agents are let in by approving them in your browser, with only what they need (`avioos login`, `avioos key create`). You › Signing in shows your passkeys, password and keys, and lets you remove them.
- avioos is called avioos on every screen. The one-line installer finds the newest beta, and `avioos start` says what to do next.
- A release offered without proof that it is still the newest now says so.
- `avioos serve --profile` runs that profile, and a profile whose folder path is too long for its socket is refused when it is made.
- Release files carry GitHub's build attestations, so you can check where a program was built (`gh attestation verify`).
- On a Mac, avioos is now an app in your Applications folder (`~/Applications/avioos.app`). System Settings › Login Items shows it as avioos with its icon, and opening it from Finder or Spotlight opens avioos. Installations of an earlier beta run the one-line installer once more to switch.
- Agents can work with your atoms through `avioos mcp`: search and read them, and create, change, move and remove them, within what their key allows and never in avioos's own system folders. They can also find and run the flows they may open.
