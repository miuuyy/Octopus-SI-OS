# Terminal client

Octopus CLI is another client of the same system. It uses the same Home,
Projects, Agents, tasks, model settings, and recorded results as the desktop
client. You can start a task in either client and continue it in the other.
The terminal does not need Computer Use to send work or read its results.

## Build and open

The distribution targets macOS 14 or later and headless Linux on x86-64 and
arm64. The [Windows x64 installer](windows.md) includes the CLI in beta.
For source builds, use the Node.js and Rust versions listed in
[Getting started](getting-started.md#prerequisites). On macOS, install the
Xcode Command Line Tools listed there as well.
On Linux, install the [C and ALSA build prerequisites](linux.md#build-prerequisites).
To build from the checkout on macOS or Linux, run

```sh
npm ci --prefix app
npm --prefix app run build:cli
./octopus
```

This builds the terminal modules and release runtime/capability distribution
under `app/build/cli`. It does not build or open the desktop app. For a terminal
presentation change, `npm --prefix app run build:cli-client` rebuilds only the
shared client modules. If Node 24 is not on your `PATH`, set `OCTOPUS_NODE` to
its executable when launching `./octopus`.

The build ends with a notice of the space its output takes and the space left on
the volume; `target/` and `app/build/` can be deleted when you need it back.

A distribution is built on the machine it targets. The build resolves the host
to one of `aarch64-apple-darwin`, `x86_64-apple-darwin`,
`aarch64-unknown-linux-gnu`, `x86_64-unknown-linux-gnu` and
`x86_64-pc-windows-msvc`. Use `--target=<triple>` to require an exact host
match. `runtime-build-receipt.json` in the output records the target and what
it carries. A Linux distribution holds the runtime, the registry and the
provider executables, copied with ordinary file copies and left unsigned. It
includes the pinned Linux Codex transport and the Node-based package doctor.
macOS and Windows each have a native client file helper. Process isolation on Linux is set
up separately, see [Linux](linux.md).

### Windows PowerShell

The Windows x64 desktop installer offers to add the CLI to your user
`PATH`. Open a new terminal after installing. If you leave that option
unchecked, use `& "$env:LOCALAPPDATA\Programs\Octopus\cli-bin\octopus.exe"`
in place of `octopus`. The launcher uses the bundled Node executable and
keeps the terminal's current directory. WSL is not required.

```powershell
octopus --version
octopus setup
octopus status --json
octopus exec --attach ".\Meeting notes.txt" "Summarize these notes"
octopus tasks
```

Use a local directory for Home. The default is `$HOME\.octopus`. A Windows
Home has its own Codex sign-in. Selecting a different Home changes which
account files the client uses. The terminal and desktop reach the same local
runtime over Windows named pipes. On Windows, use `--home` or set
`OCTOPUS_HOME` in PowerShell to change Homes. A Home's `.env` file cannot
redirect the client to another Home.

On a fresh Windows Home, setup prepares the registry and workspace before
starting the runtime. With `--no-start` the runtime stays stopped. Setup can
also attach to a running Home.

For the standalone client build, use an x64 Visual Studio developer
PowerShell with the MSVC Rust toolchain. From the repository root run

```powershell
npm ci --prefix app
npm --prefix app run build:cli
node app\cli\index.cjs --help
node app\cli\index.cjs setup
```

In an interactive chat, quote paths with spaces, for example
`/attach "C:\Project notes\Status.txt"`. Use Ctrl+J to insert a line
break when the terminal reserves Alt+Enter. Ctrl+Delete removes the next
word and Ctrl+Z undoes the edit.
For redirected prompts (`octopus exec -`), use UTF-8 or a UTF-16 file
with a byte order mark. Both little-endian and big-endian files are accepted.

### Selecting a Home

To use an existing desktop Home, select that exact directory:

```sh
./octopus --home "$HOME/.octopus"
```

The default follows the desktop convention: `OCTOPUS_HOME`, or `~/.octopus`,
with that Home's `.env` file. An explicit `--home` pins the selection. There is
no separate terminal task store. The runtime is shared; exiting the CLI leaves
it and admitted work running.

An empty Home opens setup. Choose an application pack, workspace name, optional
first Project, model, and reasoning level. When the selected provider needs
sign-in, setup prints the native sign-in address to open in
your browser. Once configured, normal startup opens Home. Setup can also be
started explicitly with `./octopus setup`. An explicit `--service-tier <id>`
selects a tier from the model catalogue and preserves it in Home and setup
Agent presets.

For OpenRouter, run `./octopus setup --provider world_provider_openrouter`.
Interactive setup offers sign-in or an existing API key. When signing in,
open the link on any device, approve access and paste the one-time code
into the hidden prompt. This works over SSH. For an installed provider,
run `./octopus connect world_provider_openrouter` to sign in again or
`./octopus connect status world_provider_openrouter` to check the saved key.
See [OpenRouter on Linux](linux.md#explicit-openrouter-models-and-privacy)
for unattended setup and model IDs.

Only one client can run setup for a Home at a time. If you started setup
in the desktop app and selected desktop extensions or workspace additions,
finish that plan in the app. Once setup is complete, the CLI can use the
same Home.

Source changes do not automatically update packages already installed in a
Home. Use matching built client/package versions. Package proof errors must
be repaired at the named owner; the terminal does not reset configured Homes
or silently replace installed files.

## Working in the terminal

Write a message and press Enter. Use Alt+Enter for a new line; pasted multiline
text remains a draft. Replies, tool activity, and questions appear in the
terminal's normal scrollback. Arrow keys navigate pickers and input history.
Type `/` to browse commands; `/help` shows the keyboard controls.

| Command | Result |
| --- | --- |
| `/home` | Continue the ongoing Home conversation. |
| `/new` | Start a task in a selected Project with one of its Agents. |
| `/project`, `/agent` | Choose or create a Project or Agent. |
| `/model` | Choose a permitted model and its reasoning level. |
| `/tasks`, `/resume` | Find and continue existing tasks. |
| `/attach <path>` | Attach a file or folder to the next message. Quote paths with spaces. |
| `/files`, `/remove` | Review or remove pending attachments. |
| `/answer` | Answer the task's current question or permission request. |
| `/stop` or Esc during work | Request Stop through the task's existing interface. |
| `/history`, `/search <text>` | Read or search recorded work. |
| `/rename`, `/archive`, `/archived`, `/restore` | Organize tasks. |
| `/delete` | Confirm deletion of a settled task; recorded evidence remains. |
| `/detach` | Exit while work continues. |

Model discovery uses the configured provider. Native Codex models come from
the installed CLI's catalogue; an OpenCodex provider uses its own declared
catalogue. Provider and Project policy still limit selection. An unavailable
model is an error, not permission to select another one automatically.

An Agent's configured Applications and Drivers supply its task capabilities.
Attachments use the same admitted artifact path as desktop attachments;
attaching a path does not grant arbitrary access to the surrounding filesystem.
Questions and permissions preserve the actual offered choices and scopes.
Closing a question with Esc sends no response; `/answer` opens it again.
After Stop, the client waits for the recorded result of any tool already in
progress before accepting the next message. A Stop acknowledgement alone does
not confirm that an external effect has ended.

Browser tools require a running, declared browser host. The CLI distribution
includes their capability packages but does not start the desktop Electron
browser host. Sending tasks, reading results, and using other configured tools
does not require that host.

## Commands for scripts and other agents

Read commands return JSON with `--json`. Task commands stream newline-delimited
JSON when waiting, including the admission receipt, activity, and final result.
They use the same user-facing operations as interactive chat.

```sh
./octopus up
./octopus up --foreground
./octopus status --json
./octopus connect world_provider_antigravity
./octopus connect status world_provider_antigravity --json
./octopus doctor
./octopus restart
./octopus down
./octopus projects --json
./octopus project create "Research" --json
./octopus project folders <project-id> ~/work/research --json
./octopus models --agent <agent-id> --json
./octopus exec --agent <agent-id> --json "Summarize the attached notes" \
  --attach ./notes.txt
./octopus send <task-id> --json "Expand the second point"
./octopus watch <task-id> --json
./octopus history <task-id> --json
./octopus inspect <run-id> --json
./octopus stop <task-id>
```

`exec --access project_access|full_access` chooses the new task's access; the
default comes from the Project and is full access unless the Project sets
project access. `agent create --application <id>` (repeatable)
connects Applications to a new Agent. `project delete <id> --yes` and
`agent delete <id> --yes` remove a Project or an Agent through the same
operations as the desktop client.

Exact IDs, unique ID prefixes, or unambiguous names select existing tasks.
`resume last` and `resume home` are available. For automation, prefer exact IDs.
Use `exec -` or `send <task-id> -` to read a prompt from standard input.
`--no-wait` returns once the input is admitted, without claiming completion.
`--timeout 60` detaches after a minute; it does not stop the task.
The `stop` command returns the control request's admission receipt. For an
active task, keep `watch` running to wait for the recorded Stop result.

`answer <task-id> <request-id> --answer '<json>'` submits a structured response.
Simple approvals can use `--decision accept`, `decline`, or `cancel`; requests
offering persistence also require their exact `selected_persistence` in JSON.
Use the `requestId` and request data emitted by `watch --json`, or answer interactively.

`export <task-id> <file>` saves the transcript. `download <task-id>
<attachment-id> <file>` retrieves an admitted attachment and verifies its
content. Both require a new destination file. `--output-last-message <file>`
saves the final reply after a waited task completes.

`delete <task-id> --yes` removes a settled task and its private active records.
The ledger and blob evidence remain available. Home cannot be deleted.

`inspect <run-id>` groups requirements by active checkpoint and epoch. You can
also select `home` or `last`. Numbers such as `#42` are ledger sequence numbers.
For each matched mark, the output identifies the arrival it proves. If an
arrival replaced an earlier pending one, the mark must name the replacement.
For a missing mark, check the latest arrival and any verification or delivery
failure. Refusals without a proven link to a requirement appear under the
checkpoint.

`--json` includes inactive checkpoints, artifact references, transfer candidates,
coverage and uncertainties. Each entry in `outstanding` includes `lastArrivalSeq`
and `lastFailure`, both null when no such evidence appears. Inspection is
read-only. The runtime decides admission and whether a repaired binding can
catch up.

| Exit code | Meaning |
| --- | --- |
| `0` | Command succeeded; waited work has a recorded completion. With `--no-wait`, only admission is confirmed. |
| `1` | Invalid request, failed operation, connection failure, or recorded task failure. |
| `3` | Work requires an operator response. |
| `124` | Waiting timed out; inspect or resume the task. |
| `130` | Work has a recorded stopped result, or Ctrl+C detached the noninteractive client. |

`status --json` reports runtime and client readiness separately. An empty Home
can have a running runtime before setup creates its client interface. Runtime
startup logs are under the selected Home's `client/logs/runtime-terminal.log`.
`up --foreground` runs transaction recovery and starts the runtime attached to
the terminal with stdout and stderr inherited. It refuses to join a running
runtime. On Windows the terminal requests a clean stop from the runtime it
started. On Unix it forwards `SIGTERM`, `SIGINT`, and `SIGHUP`. This mode also
works with service supervisors such as `systemd` (see
[Linux](linux.md#run-as-a-systemd-service)).
`down`, `restart`, and `doctor` forward to the selected runtime binary with the
same `--home` and `--bundle` resolution; pass `--json` for structured output
(`command`, `ok`, `exitCode`, `home`, `stdout`, `stderr`) while preserving the
runtime exit code. Client commands require a complete distribution (`npm --prefix
app run build:cli`, or an explicit `--bundle <path>` such as
`app/build/Octopus.app`).

The first terminal version omits voice, gesture controls, scheduled-task
editing, graphical widgets, and extension downloads. Those configured
capabilities remain part of the same Octopus installation.

Use `octopus packages check [--json]` for a read-only installed-receipt,
managed-file drift and ownership-transfer preview (exit 0 clean, 1 issues).
Use `octopus storage [--json]` for a read-only offline Home storage inventory
(ledger, interface directory totals, and top five run records with inline
amendment byte counts; exit 0 measured or absent, 1 inspection errors).
Neither command starts the runtime, binds a daemon socket, or mutates Home state.
For check output details, listing and transactionally installing optional bundled
packages after setup, see [Install optional bundled packages](linux.md#install-optional-bundled-packages).

### Idle resources and archiving

`octopus tasks` lists tasks; `octopus archive <task-id>` archives a settled
task, and `octopus restore <task-id>` restores its saved checkpoint frontier.
These are client authoring operations, not runtime control-socket requests.
The control socket supports status, stop and restart, not run archiving.

Archiving currently clears only the task's own active checkpoints. Detached
writers and memory-maintenance companions retain their routes, so archive is
**not** a whole-task process-reaping operation. Do not bulk-archive standing
sensor tasks or reusable workers just because their latest turn is idle.
No automatic age-based archival or history deletion runs in the background.

Filesystem workspace doors instead sleep after two idle minutes with no call
or unresolved result in flight, releasing their cached tool processes. A new
call wakes the door; persistent commands and unread output remain in durable
process keepers. Closed keepers exit once their output is drained and their exact
call outcome is durable; replay reads that receipt without retaining a process.
Unread output has no age-based expiry. A disconnected terminal delivery is also
reclaimed by a periodic check, independent of incoming status requests.
Browser and desktop sessions remain resident while their room owners are held.
Desktop transport readiness no longer starts its native helper; the first actual
desktop request starts it, and permission/helper failures remain explicit. The
desktop host itself remains resident to preserve viewer/control state and leases.

In a headless pack, the runtime, provider/client/service-input lives, memory
observers/writers and selected code-mode/system-room doors can still remain
resident. System-room doors already sleep when no call/result is pending.
Process-session, git-worktree, browser-session and desktop-session doors sleep
after two idle minutes,
but only after explicit room release removes every cached tool owner. An open
room conservatively pins its door, even after a command finishes; active calls
and unresolved results also prevent sleep. Failed release keeps a sleep lease
until a later successful explicit release. The next arrival wakes a fresh door
at its durable frontier without replaying completed work. These are
declaration-level expectations, not measured RSS or a promise that every installed
interface has a running life. Code-mode doors also sleep only with zero cached
room owners, empty handoff state and a caught-up owner observer. A completed cell
is not proof that its V8 context has closed; retained contexts still pin the door.
`octopus doctor` reports registry **life declarations**, not a count of
currently running OS processes; use OS process tools to measure resident work.
