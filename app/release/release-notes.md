Octopus OS is an agentic OS for long-horizon autonomy. A small Rust kernel keeps goals, permissions, runs, tools and context as durable records. The macOS and Windows apps bring them together in Home, Projects, Agents and Tasks.

This is an alpha research preview. **Windows support, Computer Use, and Gesture Mode are in beta.** Persisted formats can still change between releases, and an incompatible release asks for a fresh Home.

## What's new in Octopus {{version}}

- **In-app release checks and updates (macOS):** Packaged macOS builds check GitHub Releases using ETag caching (`304 Not Modified`) with rate-limit-aware backoff, show a dismissible update notification with a link to the release page, and download, verify (SHA-256 + code signature), and apply updates through the standard full-screen update view. Manual checks are available in **Settings → About & Diagnostics** and **Octopus → Check for Updates…**.
- **Safe Home conflict handling:** Before applying an update (or when opening a Home with incompatible persisted state), Octopus checks for runtime, database, and package compatibility conflicts. If a conflict is detected, you can **Cancel** or **Continue** — continuing preserves your previous Home intact in a sibling backup directory (nothing deleted; ChatGPT sign-in in `~/.codex` stays intact), sets up a fresh Home, and shows the saved previous Home path so you can ask Octopus itself to inspect and migrate what you need.
- **Setup disk space estimate & optional Antigravity server download:** Workspace setup displays the approximate disk space needed before creating Home and clarifies when external servers download. Google's Antigravity ACP server (~100 MB download, ~310 MB installed) downloads only if you choose an Antigravity model for Home (or connect Antigravity later in Applications); picking Codex skips that download.
- **Fixes:** Corrected the Welcome screen X link (`@miu21590`) and hardened `install.sh` to keep backup bundle swaps inside the target Applications directory for atomic replacement.

## Downloads for Octopus {{version}}

- **macOS desktop app (`Octopus-{{version}}-macos-{{architecture}}.dmg`)** for macOS 14 or later ({{architecture}}), bundling the runtime, local packages, and pinned Codex CLI.
- **Windows desktop app (beta)** for x64 (`Octopus-{{version}}-windows-x64-setup.exe`), including the terminal client, runtime, local packages and pinned Codex CLI.
- **Linux headless CLI (`Octopus-{{version}}-linux-x64.tar.gz`)** for Linux `x86_64` (with `Octopus-{{version}}-linux-x64.tar.gz.sha256` and `install-linux.sh`), bundling the release runtime, `octopus-linux-process-authority`, local packages, pinned Codex CLI, and standalone terminal client.

## macOS install

In Terminal:

```sh
curl -fsSL https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/install.sh | OCTOPUS_VERSION={{version}} sh
```

The installer checks the SHA-256 of the disk image against `checksums.txt` and copies `Octopus.app` to `/Applications` (or `~/Applications` when `/Applications` is not writable).

To install by hand, download `Octopus-{{version}}-macos-{{architecture}}.dmg`, drag Octopus to Applications, and before the first launch run:

```sh
xattr -dr com.apple.quarantine /Applications/Octopus.app
```

This build is ad-hoc signed and not notarized by Apple. Without that command macOS refuses to open it, and the tools Octopus copies into your Home would stay quarantined as well. Do not open Octopus from the disk image itself.

## macOS requirements & approximate disk space

- macOS 14 or later.
- Command Line Tools for Xcode: `xcode-select --install`. Octopus runs `python3` and `git` from them.
- A ChatGPT account for Sign in with ChatGPT. If Codex CLI is already signed in on this Mac, Octopus uses the same sign-in in `~/.codex`.
- **Disk space:** ~2.0 GB for `Octopus.app` plus ~1.1 GB for local Home setup (`~/.octopus`), and ~310 MB installed (~100 MB download) for Google's Antigravity ACP server if you keep an Antigravity model for Home (~3.4 GB total with Antigravity, ~3.1 GB with Codex only).

## Windows x64 (beta)

Download `Octopus-{{version}}-windows-x64-setup.exe` and run it as your normal user.
The installer is unsigned. It includes the desktop app, PowerShell CLI and runtime.
Use a fresh Home on a local NTFS drive and sign in from Octopus. WSL is unnecessary.
See [Windows setup and platform limits](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/docs/windows.md)
before installing or upgrading.

## Linux headless CLI (`x86_64`)

Check host prerequisites (read-only) or install the verified headless CLI release with `install-linux.sh` (`install.sh` also dispatches to `install-linux.sh` on Linux):

```sh
curl -fsSL https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/install-linux.sh | sh -s -- --check
curl -fsSL https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/install-linux.sh | OCTOPUS_VERSION={{version}} sh
```

Or download `Octopus-{{version}}-linux-x64.tar.gz` and `Octopus-{{version}}-linux-x64.tar.gz.sha256`, verify the archive, and extract it manually:

```sh
sha256sum -c Octopus-{{version}}-linux-x64.tar.gz.sha256
tar -xzf Octopus-{{version}}-linux-x64.tar.gz
cd Octopus-{{version}}-linux-x64
./octopus --version
./octopus setup
```

Requires Node.js 24+ on the host (no repository checkout or `npm install` required). For AppArmor process isolation on Linux 6.5+ / AppArmor 4+, install the bundled process authority service:

```sh
sudo sh ./linux-process-authority/install-linux.sh "$PWD/app/build/cli/runtime/bin/octopus-linux-process-authority" "$USER"
```

When upgrading an existing Linux host, re-run the authority installer from your install `<prefix>` so `/usr/libexec/octopus/octopus-linux-process-authority` (which renders AppArmor profiles) picks up updated AppArmor profile rules:

```sh
sudo sh "<prefix>/linux-process-authority/install-linux.sh" \
  "<prefix>/app/build/cli/runtime/bin/octopus-linux-process-authority" "$USER"
```

See [Linux process isolation & systemd](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/docs/linux.md) and [Terminal client](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/docs/cli.md) for headless setup and `systemd` supervision.

Setup, Home location, and diagnostics: [Getting started](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/docs/getting-started.md). Known problems: [Troubleshooting](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/TROUBLESHOOTING.md).
