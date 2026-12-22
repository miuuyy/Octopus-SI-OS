Octopus OS {{version}} adds the December models, including Claude Opus 5.6 and Sonnet 5.6. It also keeps long Homes from running out of memory, and a turn cut by a restart now continues by itself.

**Octopus OS is an alpha research preview. Windows, Computer Use on both desktop platforms, and Gesture Mode are in beta.** Quit Octopus and stop the runtime before upgrading. Keep your existing Home if a change in the on-disk format requires a fresh one.

**This version requires a fresh Home.** A Home created with 0.1.2 or earlier stops replying after the update ([#61](https://github.com/miuuyy/Octopus-SI-OS/issues/61)). Keep the old one: it still opens with the version that created it.

## Downloads

| Platform | Download | Requirements |
| --- | --- | --- |
| macOS | [Octopus for Apple Silicon](https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/Octopus-{{version}}-macos-{{architecture}}.dmg) | macOS 14+, Xcode Command Line Tools |
| Windows (beta) | [Octopus Setup for x64](https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/Octopus-{{version}}-windows-x64-setup.exe) | Windows 10 build 19041+, local NTFS storage, Git for Windows for the Codex Pack |
| Linux | [Headless CLI for x86_64](https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/Octopus-{{version}}-linux-x64.tar.gz) | Node.js 24+ and [host prerequisites](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/docs/linux.md) |

The release includes [SHA-256 checksums](https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/checksums.txt), the [Octopus license](https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/LICENSE) and [third-party notices](https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/THIRD_PARTY_NOTICES.txt).

## What's new

- **December models.** Adds Claude Opus 5.6 and Sonnet 5.6, Gemini Helium, Gemini 4 Neon, MiniMax M4 and Step 5 where their providers serve them. Models that providers withdrew are gone from the lists. The reasoning effort you choose now reaches Gemini on Vertex AI.
- **One context window.** Every provider now defaults to 500,000 tokens. Models with a smaller capacity keep their own limit.
- **OpenRouter sign-in.** Connect OpenRouter in the browser, with a code in the terminal or with an existing key. You can choose it for Home during setup.
- **Long Homes.** The client no longer rereads the whole open transcript each time another run changes, which could exhaust memory ([#57](https://github.com/miuuyy/Octopus-SI-OS/issues/57)). If a window's renderer exits, you can reload it in place.
- **Interrupted turns.** A turn that a restart cut between two calls now resumes on the same thread. A turn you stopped stays stopped.
- **Goals and runs.** Home keeps the guide for large goals after its context is compacted. A run can hand its attached artifacts to a run it creates ([#59](https://github.com/miuuyy/Octopus-SI-OS/issues/59)). Sensor updates reach a turn that is already working.
- **Windows fixes.** Starting a Home with many interfaces is allowed five minutes instead of two, so a slower PC no longer reports a failed start. Home starts with the Antigravity provider installed ([#55](https://github.com/miuuyy/Octopus-SI-OS/issues/55)). Computer Use no longer fails when it reads its credential ([#56](https://github.com/miuuyy/Octopus-SI-OS/issues/56)).

## Windows x64 (beta)

Install [Git for Windows](https://gitforwindows.org/) for the Codex Pack. Run the unsigned installer as your regular user. If you prefer PowerShell, download and review [install.ps1](https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/install.ps1) and run `.\install.ps1`. It checks the installer's SHA-256 before opening Setup.

Choose a fresh Home on a local NTFS drive and sign in from Octopus. Computer Use requires a standard, unlocked desktop session. It is unavailable to elevated processes, including an elevated Windows Server Administrator. See [Windows setup and platform limits](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/docs/windows.md).

## macOS install

Run this in Terminal.

```sh
curl -fsSL https://github.com/miuuyy/Octopus-SI-OS/releases/download/v{{version}}/install.sh | OCTOPUS_VERSION={{version}} sh
```

The installer checks the SHA-256 of the disk image against `checksums.txt` and copies `Octopus.app` to `/Applications` (or `~/Applications` when `/Applications` is not writable).

To install by hand, download and verify `Octopus-{{version}}-macos-{{architecture}}.dmg`, drag Octopus to Applications, and before the first launch run:

```sh
xattr -dr com.apple.quarantine /Applications/Octopus.app
```

The macOS build uses an ad-hoc signature and has no Apple notarization. Verify the disk image against the published checksums before clearing quarantine. Open the installed copy in Applications.

### macOS requirements

- macOS 14 or later.
- Command Line Tools for Xcode: `xcode-select --install`. Octopus runs `python3` and `git` from them.
- A ChatGPT account for Sign in with ChatGPT. If Codex CLI is already signed in on this Mac, Octopus uses the same sign-in in `~/.codex`.
- Allow space for the application, its local packages and a separate Home. Selecting an Antigravity model downloads its server during setup.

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

See [Getting started](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/docs/getting-started.md) for setup and Home locations, or [Troubleshooting](https://github.com/miuuyy/Octopus-SI-OS/blob/v{{version}}/TROUBLESHOOTING.md) for known issues.
