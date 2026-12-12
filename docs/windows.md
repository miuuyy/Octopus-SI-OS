# Octopus for Windows

The Windows x64 validation build requires Windows 10 build 19041 or later.
It includes the Electron desktop application,
the native runtime, a PowerShell-compatible terminal client and local packages.
It runs without WSL. Use a fresh Home on a local NTFS drive. This build is
unsigned. It is intended for evaluation before a public Windows release.

## Install

Download the installer artifact from a successful [Windows build](https://github.com/miuuyy/Octopus-SI-OS/actions/workflows/windows.yml)
for the revision you want to evaluate, or build it below. Extract the artifact,
then run `Octopus-<version>-windows-x64-setup.exe` as your normal user.
The installer creates a Start menu entry and offers a desktop shortcut and
an entry in your user PATH. Reopen PowerShell after changing PATH.

Open Octopus and complete setup. By default the app keeps its Home at
`%USERPROFILE%\.octopus`. Keep it separate from Homes used on other operating
systems. Paths to network shares, redirected directories and junctions are
unsuitable for a private Home. Codex sign-in belongs to the selected Home.
Use the account control in Octopus even if you signed in with a separate
installation of Codex.

To manage the same runtime from PowerShell, use the [terminal client](cli.md#windows-powershell).
If you skipped the PATH entry, the executable is at
`%LOCALAPPDATA%\Programs\Octopus\cli-bin\octopus.exe`.

```powershell
octopus doctor
octopus up
octopus status
```

The app attaches to the Home's runtime. Closing a window leaves the runtime
alone. To stop it explicitly, use `octopus down`.

## Desktop

Windows owns the caption buttons, resizing and Snap layouts. Use Alt or F10
for the window menu, F6 to cycle through visible panes, Ctrl+Tab to move
between tabs and Alt+Left or Alt+Right for navigation. The taskbar and tray
reflect activity across windows. Notifications open their associated work.
On Windows 11 build 22621 or later, the translucent sidebar can use Mica.
Contrast themes and the system transparency setting take precedence.
Camera, microphone and notification controls in Settings open the matching
Windows privacy or notification page.

For updates, open the release page offered by the app, quit Octopus, stop
the runtime and run the new installer. Back up your Home first. A changed
persisted format requires a fresh Home. Uninstalling from Windows Settings
removes the application and leaves the Home in place.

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

## Platform scope

- The browser uses the standard Electron engine. Desktop automation and the
  macOS native presentation engine are unavailable.
- Project commands use Windows PowerShell. Git and PowerShell 7 are external
  tools. Install them if your chosen commands require them.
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

The executable is `app\build\windows-x64\Octopus.exe`. The installer is in
`app\build`. Set `OCTOPUS_ISCC` to the absolute path of `ISCC.exe` if Inno Setup
is outside its default installation directory. For an unpacked build, use
`npm --prefix app run package:windows -- --unpacked`.
