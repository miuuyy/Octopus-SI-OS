# Development

Use [Getting started](getting-started.md) for the macOS build,
[Architecture](architecture.md) for the picture, and the
[contracts](contracts/README.md) for what each primitive guarantees.

## Source map

| Path | What lives there |
| --- | --- |
| [crates/](../crates/) | The kernel and its generic hosts. Nothing here knows a provider, a channel, or a tool by name. |
| [registry/interface/](../registry/interface/) | Every interface descriptor, every worker pin, and each interface's own driver code. |
| [registry/worker_environment_kind/](../registry/worker_environment_kind/) | Room descriptors with their executors and tool binaries. |
| [registry/tool/](../registry/tool/) | Tool descriptors pointing at a room's executables. |
| [registry/ee_template/](../registry/ee_template/) | Goals and their policy. |
| [registry/artifact/](../registry/artifact/) | Declared context artifacts: roles, grounding, skills. |
| [registry/mark/](../registry/mark/), [registry/verifier/](../registry/verifier/) | Outcome vocabulary and check packages. |
| [schemas/](../schemas/) | JSON Schemas for run records, movements, grants, verdicts, marks, verifiers. |
| [app/src/](../app/src/), [app/electron/](../app/electron/) | The desktop client: React presentation and Electron host operations. |
| [app/cli/](../app/cli/) | Terminal presentation over the shared client projections, authoring, setup, and artifact transports. |
| [app/distribution/](../app/distribution/) | The baseline registry, local application packs, generated-output declarations. |
| [app/schemas/](../app/schemas/) | Client-side JSON contracts: setup, packages, surfaces, extensions. |

### The kernel crates

| Crate | Role |
| --- | --- |
| `octopus-app` | The `octopus` binary: `up`, `down`, `restart`, `doctor`, `project-ee-policies`. Boots a Home and runs the arrival loop. |
| `octopus-app-server` | The composition root: registry snapshot, artifact arrival handling, and the worker-policy wiring. |
| `octopus-runtime` | Grant formation per arrival, admission, and outbound transfers. |
| `octopus-run-record` | Run and checkpoint records, grant epochs, and the run-records index. Rooms and interfaces read and author runs through it without linking the runtime. |
| `octopus-policy` | Policy shapes and their reduction: worker-interface ceilings and interface policy declarations. |
| `octopus-ee` | EE templates, instances, and the EE tree. |
| `octopus-interfaces` | Interface descriptors and worker-pin policy loading. |
| `octopus-interface-transport` | Interface life processes, hand-in, activation, and live reconciliation. |
| `octopus-interface-projection` | What an interface is handed: binding, affordance, metadata, and registry projections. |
| `octopus-descriptors` | The one strict JSON gate every descriptor crosses, and descriptor hashing. |
| `octopus-tool-registry` | Tool descriptor loading and argument validation. |
| `octopus-tool-handlers` | The passive tool-call and tool-result contract. No executable family lives here. |
| `octopus-worker-env` | Room descriptors, leasing, and the authorization gate. Room behavior lives in kind packages. |
| `octopus-marks` | Mark descriptors and the verification input and verdict types. |
| `octopus-verifiers` | The blind verifier runner: pins a package and executes its script. |
| `octopus-ledger`, `octopus-ledger-store` | Movement types and the append-only log. |
| `octopus-ledger-index` | The in-memory arrival index and the disposable SQLite index. |
| `octopus-file-storage` | Bounded file reads and writes, ordered RFC 6902 patches, and publication verification. |
| `octopus-schemas` | The published JSON Schemas. |

Adding a capability over an existing driver or room is descriptors and
bindings. A genuinely new execution family is code inside its concrete owner
folder under `registry/`. Do not put provider names, artifact semantics, or
product behavior into the crates' decision paths. See
[Extending Octopus](contracts/EXTENSION_SURFACES.md).

The [file observer example](../registry/interface/world_file_observer/examples/binding_repair.py)
demonstrates selected files becoming immutable input artifacts, a checkpoint
waiting for two independently verified snapshots, and catch-up after repairing
an exact interface binding. Its `--read-root` argument grants an explicit
existing directory; the command prints the proposed files and steps without
installing them. The observer is an interface package, while waiting and
replay use existing runtime mechanisms. Use `./octopus inspect <run-id> --json`
to inspect the resulting checkpoint and movement evidence.

The CLI allows 120 seconds for the complete read-only client doctor, independently
of per-executable probe deadlines. For unusually large Homes, set
`OCTOPUS_CLIENT_DOCTOR_TIMEOUT_MS` to an integer from 1 to 1800000. A timeout is
a failed check, never a partial pass.

## Source and Home

JSON is part of the program here. A worker ceiling or interface binding can
change behavior as much as a source edit, so a commit alone does not describe
what a user's installation is running.

![Optional clients connect to an independent runtime; the runtime reads and records Home state, while repository packages are installed into the Home registry](images/architecture/client-runtime-home.png)

The diagram separates running code from persistent files. Repository packages
reach Home through the [distribution and installation path](client.md#where-packages-come-from);
client preferences and provider credentials have the separate locations below.

| Location | Owner and purpose |
| --- | --- |
| `registry/`, `app/distribution/`, schemas | Versioned source: reusable code, descriptors, package definitions, and validation rules. |
| `Octopus.app` | A built snapshot: client, runtime, startup baseline, and optional local packages. |
| `<home>/registry/` | Installed, active descriptors and package code, including local configuration and authorized mutations. |
| Other Home files | Machine roots, runs, EEs, ledger, blobs, installation receipts, and private interface state. |
| `<home>/client/` / provider state | The client profile of that Home, including preferences and Extensions / provider-owned credentials, which `OCTOPUS_HOME` does not isolate. |

The normal loop is **edit the owning source or descriptor → run focused checks
→ build the changed distribution → exercise it against an explicitly selected
test Home → inspect the run and movement evidence**. For client presentation,
the renderer preview is the shorter loop described below. An edit in the
checkout does not automatically update a packaged app or an already-installed
package in a Home.

Octopus is a research preview. Incompatible persisted formats require a fresh
Home through normal setup. There are no schema migrations, predecessor tables,
automatic package adoption, or startup repairs of missing fields in old state.
The bundled registry initializes a new Home once; later starts use the installed
registry. Explicit package installation and recovery of interrupted operations
in the current format remain supported. Preserve sign-in credentials when
resetting a disposable Home; do not transplant old runs, checkpoints or ledgers.

Authorized local changes to descriptors, role artifacts and package code do
not invalidate an installed package. Doctor validates active contracts and
runs declared probes; it does not compare installed bytes with the bundle.

A reusable fix belongs in the source package and its checks. A user's token,
machine path, run, or personal context belongs in private state. Reproduce a
bug with the smallest relevant package/configuration and recorded evidence;
do not turn a user's Home into a source fixture. See
[Troubleshooting](../TROUBLESHOOTING.md) for collecting diagnostics and
[the client guide](client.md#where-packages-come-from) for the installation path.

## Discipline

- **Fix the contract, not the symptom.** Failures here are almost always
  architectural - the wrong data shown to the model, a missing descriptor
  field - not a capability gap. Hardcoding around one hides a problem in the system behind a workaround
  for the model.
- **No branch on identity.** Not on a worker pin, a provider, a model string,
  or an artifact label.
- **Fail closed.** A clear error beats a fallback that almost works. No silent
  semantic fallback, no placeholder success.
- **Leave evidence.** A new side effect produces an artifact and a movement.
- **Tests follow the framework.** Do not steer the work by tests: correct
  code is the goal, and a test never replaces checking the real behavior.
  Write one where it is smart, such as a stable primitive's contract or a
  boundary that breaks silently. Keep test code well under half of a change,
  and do not pin implementation details.
- **Comments describe documented architecture or nothing.** No promises, no
  migration notes, no explanations of why a change is correct.

## Checks

Install dependencies and use the Node/Rust toolchains in the build guide. From
the repository root, run the checks relevant to a change:

```sh
cargo check --locked --workspace --all-targets
cargo test --locked -p octopus-policy --lib
cargo test --locked -p octopus-runtime --lib
cargo test --locked -p octopus-ledger-index --lib
```

For client setup and presentation contracts:

```sh
cd app
npx tsc --noEmit --incremental false
npm run check:design-system
npm run test:workspace-setup
npm run test:client-setup
npm run test:chat-trace-contracts
```

The [quality workflow](../.github/workflows/quality.yml) lists the broader checks
and platform dependencies. It runs Rust contracts through `cargo nextest`, one
process per test; [`.config/nextest.toml`](../.config/nextest.toml) runs the
Code Mode, process session and file publication tests one at a time.
Source/type checks and contract tests do not prove a
fresh packaged setup, a real model reply, or physical device permissions.

The generated-trace suites (`gate_trace_properties` in `octopus-runtime` and
the `*_properties` modules of `octopus-run-authoring`) draw their cases from a
fixed seed, so a failure reports the same minimal trace on every machine. Set
`PROPTEST_RNG_SEED` to search from another seed and `PROPTEST_CASES` to change
how many cases each property runs.

The `dependency-audit` job fails on any high or critical npm advisory in the
production dependencies, or in the development dependencies that ship
(Electron in the client, Bun in the OpenCodex bridge, listed under
`shippedDevDependencies`), of the lockfiles declared in
[`app/dependency-audit.json`](../app/dependency-audit.json). It also fails on any
RustSec vulnerability, unsound or unmaintained advisory, or yanked crate in
`Cargo.lock` under [`deny.toml`](../deny.toml), and in the container room
helper's own `Cargo.lock` under its `deny.toml`. An advisory is accepted only by
an entry with its reason in one of those files. Unused and withdrawn exceptions
fail the job. Both audits read live advisory databases. A newly published
advisory can fail the job without a code change and requires a lockfile update
or a reasoned entry.
Run `node app/scripts/check-dependency-audit.cjs` from the repository root.
With `cargo-deny` 0.22.1, run
`cargo deny --locked check --deny advisory-withdrawn advisories` at the
repository root and in
`registry/worker_environment_kind/container_session/packages/octopus-container-room/helper`.

For the terminal client, `npm --prefix app run test:cli` checks transcript,
interaction, transport, packaging, and setup contracts. `npm --prefix app run
build:cli` builds its release distribution; `build:cli-client` rebuilds only the
shared TypeScript client functions. Exercise the resulting CLI with an explicit
test Home for real task and tool acceptance. The terminal imports the existing
client libraries and installed chat interface; it does not create a second task
index or runtime control API.

Run the Doomsday latency budget separately in release mode:

```sh
cargo test --locked --release -p octopus-app-server --test doomsday -- --ignored --nocapture
```

The budget is **1,000 ms of framework overhead** for a reference 5,000 ms model
response. It measures 20 artifact round trips per scenario through policy,
durable storage and verified marks: one project EE, then 1,000 project EEs and
background run records with a maximum depth of 30. Cold and warm exchanges must
both fit. Provider replies are boundary fixtures; model latency, client work and
initial setup are outside the timed exchange. No user Home or live provider is used.

### CI triggers and local results

`quality` runs when a pull request is opened, updated with new commits,
reopened, or marked ready for review. It also runs on pushes, except changes
limited to `docs/` and the root `README.md`, and supports **Run workflow**.
A newer run cancels an older quality run for the same pull request, branch or
tag. Pull request jobs use read-only repository permissions; GitHub may require
maintainer approval before running a fork's contribution. `doomsday` is manual
only. `release` runs for a pushed `v*` tag and on **Run workflow**; see
[Releases](#releases). None of them has a schedule or an automatic retry loop.

Linux checks for pull requests run on GitHub-hosted runners. For pushes and
manual runs on `main`, a maintainer can opt into [Boat CI](https://docs.boat.dev/ci).
Install the app for this repository only. For a public repository, restrict
Boat's public jobs to the maintainer's GitHub login, then set the Actions
variable `BOAT_CI_USER` to that login. Both the original actor and the person
starting a rerun must match. Each matching Linux job runs on a fresh
`boat-large` machine. Clear the variable to return new runs to GitHub.
The CLI build runs alongside the Rust tests. The workspace check also
tests the Linux network proxy.

The native macOS and Windows jobs and all release jobs run on GitHub.
On Windows, a new installer build for a push to `main` cancels an older
push build. The pinned provider build retains its own cache and queue.
The installer test sets up two separate Homes in parallel, reopens each
one and waits for both checks before uninstalling.

Local checks use no GitHub-hosted runner minutes. When publishing a local
commit status, name the checks actually run, attach it to the exact tested
commit, and retain the command results. A local check does not establish that
the Linux and macOS hosted jobs passed. Billing-blocked jobs have not tested
the code and must not be relabeled as successful tests.

From the repository root, check publication inputs with:

```sh
node app/scripts/check-public-source.cjs
```

That check reads the selected Git blobs and declared package inputs. Required
public files must be selected, and the publication controls must match the
checked files. Use it before publishing a checkout; `--worktree` skips the
staged-file inventory. It does not establish asset provenance or runtime acceptance.

## Releases

Each [release](https://github.com/miuuyy/Octopus-SI-OS/releases) includes

- `Octopus-<version>-macos-<arch>.dmg` and `install.sh`
- `Octopus-<version>-windows-x64-setup.exe` and `install.ps1`
- `Octopus-<version>-linux-x64.tar.gz`, its `.sha256` and `install-linux.sh`
- `LICENSE`, `THIRD_PARTY_NOTICES.txt` and a unified `checksums.txt`

Use the same three-part numeric version in the Cargo workspace, `app/package.json`
and both lockfiles. The release tag is `v<version>`. The Windows workflow pins
the matching installer's SHA-256 in the downloadable PowerShell script.
Both desktop bundles carry the project license and notices generated from
the [client inventory](../app/licenses/README.md) alongside runtime licenses.

The Windows installer is unsigned. The macOS app uses an ad-hoc signature
(`codesign --sign -`) and has no Apple notarization.
Keep the [Gatekeeper instructions](getting-started.md#install-the-app) with any
published download. Checksums verify downloaded bytes, not publisher identity.

After `npm --prefix app run package:mac`, build the release assets locally with:

```sh
node app/scripts/release-macos.cjs
```

On a Linux `x86_64` host after `node app/scripts/build-cli.cjs --runtime --target=x86_64-unknown-linux-gnu`,
package and verify the headless CLI release tarball locally with:

```sh
node app/scripts/release-linux.cjs
```

`release-linux.cjs` verifies `app/build/cli/runtime/runtime-build-receipt.json` and
every receipt binary SHA-256, stages the standalone CLI launcher, runtime,
`linux-process-authority` installer assets, and pure-JS runtime dependencies
into `Octopus-<version>-linux-<arch>.tar.gz`, copies `install-linux.sh`, writes
the matching `.sha256` and `checksums.txt` in `app/build/release-linux/`, and
extracts the tarball to test `./octopus --version` and distribution resolution
before finishing.

The macOS release script checks the bundle (version, identifier, minimum macOS,
architecture, managed Codex receipt, code signature), then builds the disk
image on an APFS sparse image in which byte-identical files are clones of one
copy. The bundle carries the same executables in several package owners, and
the clones keep the compressed image close to the size of the unique content.
It mounts the result, compares every path, mode, and SHA-256 with the bundle,
verifies the signature inside the image, and writes `app/build/release/` and
`app/build/release-notes.md` from [app/release](../app/release). Nothing is
uploaded.

The [release workflow](../.github/workflows/release.yml) builds macOS,
Windows x64 and headless Linux on hosted runners. A manual dispatch with no
inputs builds without publishing. The artifacts are retained for seven days.
A tag matching the app version assembles the release and verifies the unified checksums before creating
a draft on GitHub.

If the build jobs succeeded but draft assembly failed before creating a
release, dispatch the workflow on `main` with the original tag run ID in
`source_run_id`. GitHub checks the source workflow, job results and tag
commit before retrieving the original artifacts. The draft uses the notes
and binaries from that run. Existing releases are never overwritten.

Review the `quality` and Windows results for the release commit, the mounted
macOS image comparison, the Windows installation and boot, the Linux archive
check and the uploaded asset digests. Check the draft notes and downloads
before publishing. Publishing requires Contents write permission.

There is no Pages or documentation deployment workflow in this checkout. The
public documentation is the README and the linked Markdown files on GitHub.

Quit the client and runtime before replacing the release. If the release changes
persisted contracts, initialize a fresh Home and retain only sign-in credentials.
Existing runs and ledgers are not upgraded.

## Updating an installation that runs from the checkout

An installation whose launch agents start `app/build/Octopus.app` runs from the
bundle `package:mac` rebuilds. Packaging deletes that bundle first and rebuilds
it in place for several minutes, so a failed build, a crash or a reboot in the
middle leaves nothing to start. `app/scripts/safe-self-update.cjs` separates
the steps and never removes the live bundle:

```sh
node app/scripts/safe-self-update.cjs status
node app/scripts/safe-self-update.cjs build      # into app/build/Octopus.staging.app
node app/scripts/safe-self-update.cjs verify
node app/scripts/safe-self-update.cjs packages status
node app/scripts/safe-self-update.cjs restart --swap --wait-quiet --detach --log=/private/tmp/self-update.log
```

| Command | What it does |
| --- | --- |
| `status` | The runtime's control-socket status, the revisions of the live, staged and previous bundles, and the turns in flight of every run. |
| `build` | Checks available disk space (default `15` GiB, configurable via `--min-free-gb=<GiB>` or `OCTOPUS_SELF_UPDATE_MIN_FREE_GB`), fails closed with an actionable error if below threshold, then runs `package-macos.cjs` with `OCTOPUS_PACKAGE_BUNDLE` set to `Octopus.staging.app` and checks that `Octopus.app` did not change. |
| `prune` | Safely removes rebuildable staging/failed bundles (`Octopus.staging.app`, `Octopus.failed.app`) and Rust `target/` (and optionally `Octopus.prev.app` with `--include-prev`, `app/build/cli` with `--include-cli`), reporting `reclaimed_bytes`. Never touches `Octopus.app` or `~/.octopus`, and refuses symlinks or overlapping protected paths. |
| `verify` | Code signature; `build-info.json` equals `HEAD` with unmodified source (`--allow-modified-source` relaxes this); `octopus doctor` from the staged bundle against the Home; then a smoke test in a disposable Home under `/private/tmp`: install the chat and Codex packages with their dependencies, `doctor`, `up`, `restart`, `down`. `--no-smoke` skips the last part. |
| `packages status` | Installed packages compared with the live bundle's package library, and baseline registry files that differ from the bundle. Read-only. |
| `packages review` | Read-only release-review pins. Run the same review script from its complete, authenticated distribution against each selected installation. Use its `reviewDigest` to compare releases. |
| `packages sync` | Repairs every installed package whose source changed and that has no local changes, through the client's own `repairLocalPackages`. When the new version of an interface adds a setting to its `private_config`, the same command first adds it, with the package's default, to the copies made for runs (`copy_of`); settings a copy already has stay as they are, and `derived` lists what was added. Packages with local changes or errors are listed, never forced. `world_operator_chat` is repaired only with `--with-chat-client`; relaunch the client afterwards. `--only=a,b` narrows the set. |
| `swap` | `Octopus.app` → `Octopus.prev.app`, `Octopus.staging.app` → `Octopus.app`: two renames, the first undone if the second fails. |
| `restart` | Refuses while any run has a turn in flight, except `--caller-run` and each run named by a repeatable `--allow-in-flight-run <run id>` (`--force` overrides already-observed open turns, not changed or untrusted evidence). `--wait-quiet[=<seconds>]` (default 300 s, bounded to 1–3600 s) waits for open turns—including post-turn background observers—and ledger writes to settle continuously for `--quiet-for=<seconds>` (default 10 s), still failing closed immediately on runtime changes or unreadable/corrupt ledgers and failing closed on timeout. With `--swap` it swaps after the guard passes. It then sends `restart` to the control socket and waits up to 300 s for a new instance in phase `ready` in which no interface fails that was not already failing before. Otherwise it restores `Octopus.prev.app`, restarts again and exits 1, naming the regressed interfaces in `new_interface_failures`; when no runtime answers after the rollback it exits 1 naming the restored bundle to start. |
| `rollback` | `Octopus.app` → `Octopus.failed.app`, `Octopus.prev.app` → `Octopus.app`. Restart afterwards. |

The package writer's `installedDigest` covers the full installed member bytes and modes, including Home data that repair must carry forward. Do not compare that token across a release-review interval: ordinary collection use changes it. Review omits only non-executable Home-only JSON inside a manifest-declared artifact data directory, never a path shipped by the installed receipt or the incoming source. It still pins manifests, receipt identity, configuration, executable files, and other local changes. Use ordinary sync with fresh full preimages against a stopped, backed-up Home and verify its data survived; do not pass review digests as write tokens.

The background-turn guard relates a tool-result transport restart to the logical input through the admitted result arrival, its exact correspondence mark and the originating provider call's continuity. A replacement native thread is possible. The guard does not infer a closure from elapsed time, the last output on a run, or an idle run record. Unproved, overlapping, and still-open work continues to block restart.

Every build ends with a notice of how much disk space the build output takes
and how much is free on its volume. A build takes a lot of space: `target/` and
the staged or previous bundles in `app/build/` are build output and can be
deleted when you need the space back.

`build`, `prune`, `swap`, `rollback`, `restart` and `packages sync` accept `--dry-run`,
which prints the plan and changes nothing. Every command prints JSON and exits
1 when its result is not `ok`. `--home` selects another Home (default
`$OCTOPUS_HOME` or `~/.octopus`).

On headless Linux hosts, the same script automatically targets the CLI layout
(`app/build/cli` or `--install-dir=<dir>`) and integrates with `systemd`
(`--service`, `--authority-service`, `--user-service`, `--require-authority`)
without invoking `sudo`; see
[Staged self-update for systemd installations](linux.md#staged-self-update-for-systemd-installations).

What the tool relies on, and its limits:

- The runtime restarts by executing its own path again, and the launch agents
  name `app/build/Octopus.app` by absolute path, so a renamed-in bundle is
  picked up by `restart` and by launchd alike. The Electron client keeps
  running the old code until it is relaunched.
- Use `restart`, never `octopus down`: a clean stop exits 0 and a launch agent
  with `KeepAlive` on unsuccessful exit does not start it again.
- A restart stops the tool room that started it. From a run, pass `--detach
  --log=<file>` and read the log in the next turn.
- The turn guard does not use a run record's `status` field, which is not
  maintained. Client chat runs are read from the client projection
  (`projection.operator.chats.status`). Every other run (a service, memory or
  sensor-triggered run without a chat surface) is folded from the movement
  ledger: a provider `turn/start` dispatch recorded since the running runtime
  started opens a turn. A completion, terminal error, interruption result or
  output must match the provider and exact input or observed native turn; a
  closing label alone does not establish quiet. A missing, unreadable or torn
  ledger, unreadable dispatch, or unresolved ambiguous closure refuses the
  restart. The updater checks the ready runtime generation and turn frontier
  again before any automatic swap or restart. Retry after activity settles if
  the ledger changes during inspection. These checks do not atomically stop new
  admissions: coordinate a quiet window. Standalone `swap` is a low-level
  bundle operation, not the guarded restart path.
- Interface health is compared by identity. An interface that fails after the
  restart and did not fail before is a regression even when another interface
  recovered and the number of failures is unchanged.
- A rebuilt bundle does not update `<home>/registry`. Packages change through
  `packages sync`; baseline files such as EE templates are copied once at first
  boot, and `packages status` only reports their drift.
- `doctor` resolves provider executables on `PATH`; the tool keeps
  `/usr/local/bin` on it. Without it, a Home with CLI providers reports them
  absent.
- Rollback restores the bundle, not Home state. A new kernel that changes a
  persisted format still needs a fresh Home.

`node app/scripts/test-safe-self-update.cjs` covers swap, rollback, the guard
for client and background runs, the failure-identity check and the rollback
path on temporary bundles, a temporary ledger and a fake control socket.

## Client iteration and acceptance

For a browser renderer preview, from the repository root:

```sh
npm --prefix app run dev
```

Vite serves the renderer on the local address it prints. Electron-only operations
and runtime-backed flows require the desktop app; the browser preview cannot
stand in for their acceptance.

Test the built `app/build/Octopus.app` with its bundled release runtime and
capability executables. Use a dedicated test Home and the actual onboarding
flow. Keep real user Homes, credentials, and accepted UI behavior intact. An
integration needing login or macOS permissions must be exercised separately;
missing credentials are an explicit limit on the result.

The fresh packaged onboarding runner documents its modes with:

```sh
npm --prefix app run dev:onboarding -- --help
```

After preparing the build prerequisites, run both modes from the repository root:

```sh
headers="$(node app/native/runtime.cjs headers)" &&
OCTOPUS_NATIVE_NODE_HEADERS="$headers" \
  npm --prefix app run dev:onboarding -- --mode unauthenticated

npm --prefix app run dev:onboarding -- --mode reused-auth \
  --auth-file /absolute/path/auth.json --target task --no-build
```

Each run creates empty, isolated client, runtime, and provider Homes. The first
mode builds and signs the app, walks welcome, opens browser sign-in, and cancels
it. It does not claim a completed login. The second copies only the selected
credential, completes setup, and requires rendered replies in Home and a new
task. It removes the credential copy afterward.

`--no-build` requires a previous successful harness build whose source and bundle
hashes still match. Reports and screenshots stay in ignored
`.private/onboarding/`. Read the report's requested boundary and result before
calling onboarding verified; the runner does not certify every capability or
macOS permission.

Change schema-owned data explicitly and validate it at its owner. Do not hide
malformed old data behind startup migrations, fallback models, or a degraded
success path. Report any source/documentation mismatch and what remains
unverified in the change description.

Maintenance turn status is a finite read, not a chat list or a cached Home
projection. The updater validates the complete ledger and resolves active client
surfaces and EE lineage; background dispatches use the exact transport proof.
The client owner can omit native-source/stream observations only after no pending
or future user/voice input can need them. A proved ordinary source/start/matched
completion then resets the client state, not independent tool effects. The final
fold is not an incremental checkpoint. The restart poll may reuse an answer only
in-process, for the same runtime and a revalidated full evidence read set. The updater loads the client turn reader from the selected distribution. A missing reader prevents maintenance.
