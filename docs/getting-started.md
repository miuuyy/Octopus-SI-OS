# Getting started

The research preview runs locally on macOS and through the headless Linux
[terminal client](cli.md). For the Windows x64 desktop and CLI validation
build, see [Octopus for Windows](windows.md).

On macOS, install a published binary as described below,
or [build from source](#build-from-source). You finish setup inside the app:
onboarding starts with **Sign in with ChatGPT** (no separate CLI login), and
workspace setup includes both Antigravity (defaulting Home to Gemini 4 Neon)
and Codex.

For the terminal client and its independent build command, see
[Terminal client](cli.md). Both clients use the same Home and runtime.

## Install the app

The [release workflow](../.github/workflows/release.yml) builds a disk image
for Apple Silicon, `Octopus-<version>-macos-arm64.dmg`, with `checksums.txt`
and `install.sh`, alongside the Linux `x86_64` headless CLI tarball and
`install-linux.sh`. A version tag creates a **draft** release; it is not an
available download until a maintainer publishes it on
[GitHub Releases](https://github.com/miuuyy/Octopus-SI-OS/releases).
Check that a published release and its assets are available before using the
installer. A draft or a workflow artifact is not a public release; if none is
published, the latest-release URL returns 404 and you need the source build below.

Requirements:

- macOS 14 or later on Apple Silicon.
- Command Line Tools for Xcode (`xcode-select --install`). Octopus runs
  `python3` and `git` from them; a Mac without them offers the install the
  first time something calls `python3`.
- A ChatGPT account for Codex, live voice, and dictation (plus an Antigravity
  account if you keep the default Gemini 4 Neon model for Home). Without an
  account, you can explore the read-only **Test** profile. Additional providers
  (Google Gemini, Vertex, Claude Code, API-key or OpenAI-compatible endpoints)
  can be added in **Applications**.

Once a release is published, install it from Terminal:

```sh
curl -fsSL https://github.com/miuuyy/Octopus-SI-OS/releases/latest/download/install.sh | sh
```

The installer checks macOS and the Command Line Tools, verifies the disk
image against `checksums.txt`, and copies `Octopus.app` to `/Applications`
(`~/Applications` when `/Applications` is not writable). Set
`OCTOPUS_VERSION=<version>` to install a specific release, or
`OCTOPUS_APPLICATIONS_DIR` to choose the folder.
On Linux, `install.sh` dispatches to `install-linux.sh` (verified against
`checksums.txt` when fetched remotely); see
[Linux headless installer and host preflight](linux.md#headless-release-installer-and-host-preflight).

To install by hand, download the disk image, drag Octopus to Applications,
and run this once before the first launch:

```sh
xattr -dr com.apple.quarantine /Applications/Octopus.app
```

The build is ad-hoc signed, not notarized by Apple. A browser marks the
download as quarantined, and macOS then refuses to open the app. **Open
Anyway** in System Settings would admit only the app itself: Octopus copies its
tools into your Home when it installs packages, the copies keep the quarantine
mark, and macOS would block them one by one. The installer above downloads
with `curl`, so nothing it installs is quarantined. Do not run Octopus from the
mounted disk image.

To update, use the in-app update notification (or **Settings → About & Diagnostics → Check for updates** / **Octopus → Check for Updates…**), or quit Octopus and its runtime and run `install.sh` again. Packaged macOS builds check GitHub Releases with ETag caching, verify SHA-256 checksums and bundle signatures, and check your current Home for runtime/package compatibility conflicts before replacing `Octopus.app`. Octopus is a research preview: releases with incompatible persisted formats require a fresh Home through setup. When a conflict is detected, Octopus lets you cancel or continue — continuing preserves your previous Home intact in a sibling backup directory and gives you its path so you can ask Octopus to help migrate what you need after fresh setup. Existing Homes are never silently migrated or repaired on startup; your Codex sign-in in `~/.codex` stays intact.

The installer stages the new app before moving a Home. If it cannot confirm
that the runtime has stopped or the backup path is already occupied, it stops.
On installation or launch-command failure it tries to restore the previous app,
Home and backup location record. The launch command cannot confirm that the
client finished starting. Keep your own backups in case of a power failure.

To uninstall, delete `Octopus.app`; your Home (`~/.octopus` by default) and the
Codex sign-in in `~/.codex` stay until you remove them.

## Build from source

Building from source is useful for development and architectures without a
published release, and is required when no binary release is available.

### Prerequisites

- macOS 14 or later, with the checkout on an APFS volume.
- Xcode 26 or later, or its Command Line Tools (`xcode-select --install`),
  including Clang, Swift 6.2 or later, the macOS SDK, and `/usr/bin/python3`.
  The desktop session package declares `swift-tools-version:6.2`, so older
  tools fail `swift build`; see [Troubleshooting](../TROUBLESHOOTING.md#the-build-fails).
- The latest patch release of [Node.js 24 LTS](https://nodejs.org/en/download)
  and its bundled npm. Client development dependencies require at least
  Node.js 24.15.0 within this LTS line.
- Current stable [Rust](https://www.rust-lang.org/tools/install) and Cargo.
  The workspace and locked dependencies require at least Rust 1.96.
  Use current stable for the preview build.
- Internet access to fetch dependencies and the pinned provider distribution.
  A ChatGPT account is needed for desktop onboarding (plus Antigravity if you
  keep the default Home model), or you can use the read-only **Test** profile.

The packager builds for the architecture of the Node process running it. Use a
native Node installation on Apple Silicon. Intel packaging has a source path but
is not established as a tested preview distribution here.

### Build

```sh
git clone https://github.com/miuuyy/Octopus-SI-OS.git
cd Octopus-SI-OS
npm ci --prefix app
```

The native presentation build requires the headers of the Node inside the
pinned Electron, independently of the Node version running npm.
`app/native/runtime.json` pins Electron 45.5.0, its Node 24.22.3, the sha256 of
the headers archive (from the [Node.js release manifest](https://nodejs.org/download/release/v24.22.3/SHASUMS256.txt))
and the sha256 of the Electron archives. Electron no longer downloads its
binary on install; packaging fetches the
checksum-pinned Electron archive itself (`node app/native/runtime.cjs electron`
does the same by hand). Fetch the verified headers, then package and open the app:

```sh
headers="$(node app/native/runtime.cjs headers)" &&
OCTOPUS_NATIVE_NODE_HEADERS="$headers" npm --prefix app run package:mac &&
open -n ./app/build/Octopus.app
```

Packaging builds the renderer, release runtime, capability executables, and
provider bridge; it includes the managed Codex distribution and verifies an
ad-hoc code signature. The output is `app/build/Octopus.app`, built for this
machine. It is not a notarized installer or a universal binary. Repackaging
replaces that bundle in place.

If your running installation uses this checkout's bundle, do not run
`package:mac` against it. Follow the [staged self-update procedure](development.md#updating-an-installation-that-runs-from-the-checkout)
to build and verify a separate bundle before scheduling a swap.

Packaging ends with a notice of the space the build output takes and the space
left on the volume. A build takes a lot of it: `target/` and the staged or
previous bundles in `app/build/` can be deleted when you need the space back.

## First setup

Follow the client screens. The actions depend on the setup already present on
your machine:

- **Sign in with ChatGPT** opens browser authentication, used for Codex, live
  voice, and dictation. Complete it in the browser and return to the client.
  To look around first, unlock the **Test** profile, a fixture lab with no live
  runtime ([client guide](client.md)).
- The access screen lets you configure or enter the local administrator password.
- The embedded launch terminal prepares a command ending in `octopus up`.
  Press Enter to run it and wait for the runtime's ready state.
- Workspace setup asks for a starting structure, project names, the Home
  provider and model, and optional capabilities, and displays the approximate
  disk space required (~1.1 GB for local Home components, plus ~310 MB
  installed / ~100 MB download for Google's Antigravity ACP server if Home uses
  Antigravity). The base pack includes both Antigravity and Codex descriptors:
  Home defaults to Gemini 4 Neon (`low`) via Antigravity, with a separate Codex
  voice model choice when Home uses a non-ChatGPT provider. If Home uses
  Antigravity, setup downloads the Antigravity ACP server and connects it in
  the browser before opening Home; if you pick Codex instead, only the
  lightweight Antigravity descriptor is installed and the Antigravity server is
  not downloaded unless you connect it later in **Applications**. Review the
  choices and select **Set up Octopus**. To start from someone else's setup
  instead, see [Setup files](#setup-files).

![Local client lock screen asking for the Administrator or Test password](images/client/client-lock.png)

The local access password is separate from provider sign-in. Later,
**avatar → Log out** returns to this gate without removing your Home or
provider credentials.

When the client reaches Home, send a short message. A model reply checks the
connection; exercising a task's granted tools checks that task's capability setup.

For a new task, use **Create agent** if the Agent list is empty. Choose a Project
and an offered model, review capabilities, and create the Agent. Then choose its
Project and select the Agent in the task composer.

The [desktop client guide](client.md) explains Home, Tasks, voice, gestures,
and how Applications and Drivers become available to a project.

Model availability and usage limits belong to the provider account. Additional
applications and voice capabilities can require their own credentials and macOS
permissions.

### Setup files

A setup file (`<name>.octopus-setup.json`) is plain JSON with what the setup
wizard asks for: the space, the projects, the capabilities and where each one
is available, and optionally the model. It can also carry a whole workflow:
folders and the files in them, skills, attached artifacts, Agents and triggers.
It never carries keys, accounts, tasks, history or memory.

- **Import:** **Import setup…** on the wizard's first step fills every step
  from the file. Check the steps and select **Set up Octopus**, then connect
  accounts in **Applications**. A file that needs a component or model this
  Octopus does not offer is refused, with the reason under the button. The
  review step lists everything else the setup creates. A trigger in it starts
  work by itself, so import only setups you trust.
- **Ready-made:** the import dialog opens in the app's `setups` folder, which
  holds [Math research](../app/distribution/setups/math-research/README.md).
- **Export:** **Export setup…** on the wizard's review step, or
  **Settings → General → Setup file** in a running Home. The review step
  exports everything; a running Home exports the space, projects,
  capabilities and model.

<details>
<summary><b>The format</b></summary>

<br>

```json
{
  "schema": "octopus.setup",
  "schema_version": 1,
  "space": { "name": "Founder", "goal": "Operate life and work" },
  "projects": [
    { "id": "work", "parent": null, "name": "Work", "goal": "Ship the product", "icon": "briefcase", "color": "indigo" },
    { "id": "site", "parent": "work", "name": "Site", "goal": "Keep the site live", "icon": "globe", "color": "teal" }
  ],
  "capabilities": [
    { "kind": "application", "id": "world_cron", "projects": [] },
    { "kind": "application", "id": "world_provider_antigravity", "projects": ["work", "site"] },
    { "kind": "driver", "id": "driver.browser_session", "projects": ["site"] },
    { "kind": "pack", "id": "codex", "projects": [] }
  ],
  "model": {
    "provider": "world_provider_antigravity",
    "id": "gemini-4-neon",
    "reasoning_effort": "low",
    "voice_model": "gpt-live-1.1-codex"
  }
}
```

Octopus reads exactly these fields. `parent` is another project's `id` or
`null`. `projects` on a capability lists where it is offered, for the ones the
wizard lets you limit to projects, such as drivers. `model` is optional. Icons
and colors are the ones the project editor offers.

A workflow adds these optional fields:

```json
{
  "projects": [
    { "id": "site", "parent": null, "name": "Site", "goal": "Keep the site live", "icon": "globe", "color": "teal",
      "folders": ["~/site/code", "~/site/notes"] }
  ],
  "files": [{ "path": "~/site/notes/brief.md", "text": "…" }],
  "artifacts": [{ "id": "house-rules", "description": "How this Home works.", "from": "texts/house-rules.md" }],
  "skills": [{ "id": "site-release", "title": "Release the site", "description": "…", "applicability": "…",
    "from": "skills/site-release.md", "projects": ["site"] }],
  "agents": [{ "id": "editor", "project": "site", "name": "Editor", "icon": "strict",
    "model": { "provider": "world_provider_codex", "id": "gpt-6.2-sol", "reasoning_effort": "high" }, "artifacts": ["house-rules"] }],
  "triggers": [{ "id": "morning-check", "project": "site", "schedule": { "cron": "0 9 * * *" }, "text": "…",
    "artifacts": ["house-rules"] }]
}
```

- **Folders** are paths in your user folder (`~/…`), not hidden and not in
  `Library`. Setup creates the missing ones and makes them the project's
  source folders.
- **Files** go inside those folders. A file that already exists is kept.
- **Artifacts** are attached: the Agents and triggers that name one always have
  its current text in context. Each becomes `artifact-<id>` in the registry.
- **Skills** become entries of the Home's library. `projects` limits one to
  those projects; an empty list offers it everywhere.
- **Agents** belong to a project and name their model.
- **Triggers** are copies of the clock (`world_<id>`), each bound to its own
  task. `schedule` is one of `once_after_seconds` (from the end of setup),
  `interval_seconds` or `cron` (local time). `project` is a project's `id`, or
  `null` for the space; a trigger in the space can name the `folder` it works
  in. Without `model` it uses Home's. Another provider must already be
  connected.

`from` names a text file beside the setup file and replaces `text`, so a large
setup can be a folder. The file and everything it brings may hold up to 1 MiB.

</details>

## Codex CLI

The app bundles [Codex CLI 0.177.1](https://github.com/openai/codex/releases/tag/rust-v0.177.1)
and verifies the pinned platform archives when packaging. You do not need to install Codex, and a
Codex CLI you installed yourself is neither used nor updated by Octopus.

Keep the managed CLI and its provider packages on the same Octopus release.
Codex 0.172 removed `plugin_discovery_prefetch`. A provider copied into an
older Home that still requires this feature will refuse to start with the new
binary. A fresh Home created with the updated bundle has matching descriptors.

The sign-in is shared. **Sign in with ChatGPT** keeps its credential in the
machine's Codex home, `~/.codex` unless `CODEX_HOME` says otherwise - the same
place Codex CLI uses. So:

- If Codex CLI on this Mac is already signed in with ChatGPT, Octopus starts
  signed in.
- Signing in or out in either one changes it for both. Both take the same
  write lock, `auth.lock` in that Codex home, so a token refresh in Octopus and
  one in Codex CLI never overwrite each other.
- Choosing another ChatGPT workspace or adding an account in
  **Settings → Account** also changes it for Codex CLI. Codex keeps one ChatGPT
  sign-in at a time, so adding an account replaces the current one.
- Octopus needs a ChatGPT sign-in. If `~/.codex` holds an API-key login, setup
  asks you to sign in with ChatGPT, and doing so replaces that login for Codex
  CLI as well.

To keep them apart, launch Octopus once with its own Codex home:

```sh
open -n --env OCTOPUS_HOME="$HOME/.octopus" --env CODEX_HOME="$HOME/.octopus/codex" /Applications/Octopus.app
```

Octopus remembers this pair in `~/Library/Application Support/Octopus/launch.json`
and uses it for later launches from the Dock or Finder.

## Local data and diagnostics

By default, the app uses `~/.octopus` as its Octopus Home. The active registry,
run and EE records, ledger, interface state, and client setup data live there.
Provider sign-in uses the machine's Codex authentication boundary, normally
under `~/.codex`; authentication is not contained entirely in the Octopus Home.
Treat both locations as private.

The commands below use the installed app at `/Applications/Octopus.app`; for a
build from source, use `./app/build/Octopus.app` from the checkout root.

For a separate preview Home, launch the app with the environment variable:

```sh
open -n --env OCTOPUS_HOME="$HOME/.octopus-preview" /Applications/Octopus.app
```

Keep the Home path short: macOS Unix sockets have a path-length limit. This
separates Octopus state, but does not create a separate provider account (see
[Codex CLI](#codex-cli)).

Inspect the selected default Home without booting:

```sh
/Applications/Octopus.app/Contents/Resources/app/bin/octopus doctor
```

For a custom Home, pass the same `OCTOPUS_HOME` to diagnostics. A healthy boot or
doctor report does not prove that every provider or tool works. If setup fails,
retain the displayed error and use the client's explicit retry/sign-in action;
do not reset the Home or replace its descriptors to make an error disappear.
