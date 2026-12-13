# Octopus for Windows

The Windows x64 beta includes the desktop app, the terminal client, the
runtime and local packages. It runs on Windows 10 build 19041 or later
without WSL. Use a fresh Home on a local NTFS drive.

## Install

Download `Octopus-<version>-windows-x64-setup.exe` from the
[latest release](https://github.com/miuuyy/Octopus-SI-OS/releases/latest).
The installer is unsigned. Before upgrading, quit Octopus and run
`octopus down`. Run the installer as your normal user.

To check the download first, compare its SHA-256 with the matching entry
in `checksums.txt` from the same release. Alternatively, download and
review `install.ps1` from that release. If your PowerShell policy allows
scripts, run `.\install.ps1` to download the matching installer, check
its SHA-256 and open Setup. To check a file you already have without
starting Setup, substitute its file name below.

```powershell
.\install.ps1 -InstallerPath '.\Octopus-<version>-windows-x64-setup.exe' -VerifyOnly
```

The installer creates a Start menu entry and offers a desktop shortcut and
an entry in your user PATH. Reopen PowerShell after changing PATH.

For the Codex pack, install [Git for Windows](https://gitforwindows.org/)
and check that `git --version` works in a new PowerShell window. The coding
environment requires `git.exe` on PATH even before the first Git command.

Open Octopus and complete setup. By default the app keeps its Home at
`%USERPROFILE%\.octopus`. Keep it separate from Homes used on other operating
systems. Paths to network shares, redirected directories and junctions are
unsuitable for a private Home. Codex sign-in belongs to the selected Home.
Use the account control in Octopus even if you signed in with a separate
installation of Codex. Dictation and usage history follow the selected Home.
Windows selects the Home before reading its `.env` file. To select a different
Home, set `OCTOPUS_HOME` before opening the app or pass `--home` to the CLI.
Changing `CODEX_HOME` in the shell or in `.env` cannot switch this account.

If desktop setup stops after you confirm your choices, reopen the same Home
in the desktop app. Octopus checks the saved plan and the installed components
before it continues. You may still need to sign in to the selected provider.
Only one client can run setup for a Home at a time. If setup stops after it
creates your workspace, resume the saved plan to finish configuring projects
and optional features.

When Windows defaults to Administrators ownership, the installer and both
clients select the current user as the owner of files they create. This
leaves existing files and system settings unchanged. If an earlier build
installed group-owned programs, quit Octopus, run `octopus down`, uninstall
the app and install the current build. This keeps your existing Home.
If files inside Home belong to another account or group, keep that Home
intact and select a fresh local directory.

To manage the same runtime from PowerShell, use the [terminal client](cli.md#windows-powershell).
If you skipped the PATH entry, the executable is at
`%LOCALAPPDATA%\Programs\Octopus\cli-bin\octopus.exe`.

Run `octopus doctor` before starting the runtime. While providers are live,
their temporary Windows permissions can cause the check for a private
working directory to fail. Use `octopus status --json` to inspect a running
Home.

```powershell
octopus doctor
octopus up
octopus status
```

The desktop launch terminal uses the bundled CLI to start the runtime.
Closing the terminal leaves Home running. Use `octopus down` to stop it.
Wait for shutdown to finish before replacing the installation so the
running interfaces can release temporary access to their files.

## Desktop

Windows owns the caption buttons, resizing and Snap layouts. Use Alt or F10
to focus the menu bar. Alt+F, Alt+E, Alt+V and Alt+H open File, Edit, View
and Help. View includes the list of open windows. Use F6 to cycle through
visible panes, Ctrl+Tab to move between tabs and Alt+Left or Alt+Right for
navigation. The taskbar and tray reflect activity across windows.
Notifications open their associated work.
On Windows 11 build 22621 or later, the translucent sidebar can use Mica.
Contrast themes and the system transparency setting take precedence.
Camera, microphone and notification controls in Settings open the matching
Windows privacy or notification page.

If Windows blocks a call, open the microphone settings from the call and
allow microphone access for desktop apps. If Octopus reports that no input
is available, check **Sound → Input**. In Remote Desktop, enable microphone
redirection in the connection settings and reconnect.

Use **Home → + → Open browser**, **View → Open Browser** or **Ctrl+L** to
search or enter an address. **Open Task Browser** shows a page already in
use by a task. Your browser tabs stay separate from the task's tabs.

For updates, open the release page offered by the app, quit Octopus, stop
the runtime and run the new installer. Back up your Home first. A changed
persisted format requires a fresh Home. Uninstalling from Windows Settings
removes the application and leaves the Home in place.

If the app offers to archive a Home and start fresh, review the destination
before confirming. Windows releases the profile when Octopus exits. On
restart, Octopus moves the original Home to the displayed sibling folder
before opening a new profile. Close other processes using that Home if
Windows reports it is still in use.

## Computer use

Use a standard Windows session with Octopus and the target app running at
normal user privileges. Keep the desktop unlocked and the Remote Desktop
connection active. Elevated windows and the secure desktop are out of scope.

Windows Server's built-in Administrator can start every program elevated,
even when you open it from the Start menu. In that session Octopus refuses
to enable Computer use. Reconnecting to the same account does not change
its privileges. Use a standard account for desktop control. The task browser
works independently of this setting.

1. In the Live window, open **Settings → Computer use** and enable **Any App**.
2. Ask Home or a task with Desktop Session to work in an application.
   Review its request to launch an app separately from a request to view and
   control that app's windows. If an app cannot be launched from the catalog,
   you can open it yourself and select its existing window.
3. Keep the selected window visible. Octopus works in the foreground.
   Moving, covering or changing the window can require a fresh observation.
4. Press **Esc** during control or choose **Stop** to interrupt it. Locking
   Windows or disconnecting also stops control. Enable it again in Settings
   when ready. Remove saved decisions under **Always-allowed apps**.

The desktop client hosts the driver. A running terminal or a provider sign-in
alone cannot control applications.

## Files and commands

Use full local paths such as `C:\Users\Alex\Projects\Example`. A project on
one drive does not grant access to the whole machine. Restricted processes
run in AppContainer and Windows Job Objects keep their children together.
The runtime checks a nested tool request against the original entry in the
movement ledger before it starts the tool.

On the setup review screen, check the access requested by Home. Full access
can span drives within your Windows account's permissions. Selecting a working
folder sets the starting directory. Choose Project access before starting a
task to restrict it to the project and its granted folders.

Use a project folder for file creation. The isolated file tools can open a
specific existing file outside the project when access is granted. They
cannot create a new file there or list a drive root. Use a directory such as
`D:\Projects\Example` as the search or listing target.

For linked Git worktrees, explicitly grant `git_common_root` when the shared
Git directory is outside the granted checkout and worktree roots. A pointer
in `.git` cannot grant access to another directory.

For a file edit that names individual destinations, the process responsible
for publishing the change checks each destination and any required previous
contents. The tool does not need write access to the parent directory. If
another program changes the file or holds it open without allowing replacement,
inspect the current file before retrying.

Scheduled triggers use the bundled time zone database. Select `local` to
follow the Windows time zone, or use an IANA zone such as `Europe/Warsaw`
to keep a schedule in the same place when you travel.

To check scheduled work, run `octopus status --json` and inspect
`interfaceFailures`. Each enabled trigger runs the packaged Python interpreter
with its declared Windows dependencies.

World Watch can observe a local file, poll an HTTP endpoint, or receive
webhooks. For a local file, grant read access to its parent directory and
use an absolute path on a local drive. Keep the configuration and the
watched file separate. With `hold_while_working` enabled, the trigger
holds a change until the task is idle.

Windows installs the shared storage helper from `world_cron` with the
watch and messaging packages that need it. Each uses its own private
directory. Credentials such as `github.token` must belong to the Windows
account running Octopus. Keep them in that interface's private directory
and out of shared folders.

## Platform scope

- The browser uses the standard Electron engine. Desktop Session uses the
  foreground Windows desktop. The native macOS presentation engine is
  specific to macOS.
- Project commands use Windows PowerShell. Install PowerShell 7 separately
  if a command needs it.
- The restricted project environment refuses persistent shell commands when
  the command would outlive its isolation. A nested launch is refused if its
  authority cannot be reconstructed from the original request.
- If a browser process stops while a file upload awaits approval, repeat the
  file selection in the new session. A pending approval cannot start a new
  browser process. Code Mode also needs a new invocation after its process
  loses the running JavaScript context.
- Windows checks use an isolated runner. Installer and runtime checks do not
  assess window placement, accessibility, notification delivery or the visual
  experience on physical displays.

## Build from source

Use an x64 Developer PowerShell for Visual Studio with the C++ desktop tools
and a Windows SDK. Install the stable MSVC Rust toolchain, Git, Python for
node-gyp, Node.js 24.22.3 with npm 11, and Inno Setup 6. Use a short checkout
path with Git long paths enabled. Run these commands at the repository root.

```powershell
npm --prefix app ci --ignore-scripts
npm --prefix app run package:windows
```

Packaging builds the provider's Codex executable from the pinned upstream
tag with the Windows Home and thread history path resolver. It needs Git, rustup, curl and access to
the upstream source and verified V8 archives. The desktop sign-in client
uses the original release executable. The provider uses the same version,
with its directory identity checked inside AppContainer. Its networking
runtime declares `registryRead` for network initialization and
`lpacIdentityServices` for the Windows TLS handshake. Both capabilities
remain scoped to processes that explicitly request them.

The executable is `app\build\windows-x64\Octopus.exe`. The installer is in
`app\build`. Set `OCTOPUS_ISCC` to the absolute path of `ISCC.exe` if Inno Setup
is outside its default installation directory. For an unpacked build, use
`npm --prefix app run package:windows -- --unpacked`.
