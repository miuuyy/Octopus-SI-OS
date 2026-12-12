#![forbid(unsafe_code)]

use std::path::{Path, PathBuf};

use tokio_util::sync::CancellationToken;

use octopus_interface_transport::{
    prepare_interface_activation_reconciler, InterfaceActivationArrival, InterfaceBootEvent,
    SystemInterfaceEmission,
};
use octopus_ledger_store::DurableBlobs;
use std::sync::Arc;

mod boot_report;
mod bootstrap_ees;
mod daemon;
mod doctor;
mod ledger_writer;
mod registry_install;
mod runtime_control;
mod runtime_instance;
pub use daemon::run_daemon;

fn canonical_local_path(path: impl AsRef<Path>) -> std::io::Result<PathBuf> {
    let path = std::fs::canonicalize(path)?;
    #[cfg(windows)]
    let path = octopus_file_storage::windows::normalize(&path)?;
    Ok(path)
}

fn installed_source_registry_root(
    installation_root: &Path,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let path = std::env::var_os("OCTOPUS_SOURCE_REGISTRY")
        .map(PathBuf::from)
        .unwrap_or_else(|| installation_root.join("registry"));
    canonical_local_path(&path)
        .map_err(|error| {
            format!(
                "source registry root '{}' cannot be canonicalized: {error}",
                path.display()
            )
        })
        .map_err(Into::into)
}

fn runtime_installation_root() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let root = match std::env::var_os("OCTOPUS_INSTALLATION_ROOT") {
        Some(root) => PathBuf::from(root),
        None => {
            let executable = std::env::current_exe()?;
            let profile_root = executable
                .parent()
                .ok_or("runtime executable has no profile directory")?;
            if profile_root.file_name().and_then(|name| name.to_str()) == Some("bin") {
                profile_root
                    .parent()
                    .ok_or("runtime executable bin directory has no installation root")?
                    .to_path_buf()
            } else {
                let target_root = profile_root
                    .parent()
                    .ok_or("runtime executable has no target directory")?;
                if target_root.file_name().and_then(|name| name.to_str()) != Some("target") {
                    return Err(format!(
                        "runtime executable '{}' is outside a bin installation or target profile; OCTOPUS_INSTALLATION_ROOT is required",
                        executable.display()
                    )
                    .into());
                }
                target_root
                    .parent()
                    .ok_or("runtime executable target directory has no installation root")?
                    .to_path_buf()
            }
        }
    };
    if !root.is_absolute() {
        return Err(format!(
            "runtime installation root must be absolute: {}",
            root.display()
        )
        .into());
    }
    let root = canonical_local_path(&root).map_err(|error| {
        format!(
            "runtime installation root '{}' cannot be canonicalized: {error}",
            root.display()
        )
    })?;
    if !root.join("registry").is_dir() {
        return Err(format!(
            "runtime installation root '{}' has no registry directory",
            root.display()
        )
        .into());
    }
    Ok(root)
}

fn octopus_home_dir() -> PathBuf {
    if let Some(home) = std::env::var_os("OCTOPUS_HOME") {
        return PathBuf::from(home);
    }
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
        .map(|h| PathBuf::from(h).join(".octopus"))
        .unwrap_or_else(|| PathBuf::from(".octopus"))
}

fn spine_durable_root() -> PathBuf {
    octopus_home_dir().join("ledger")
}

async fn forward_interface_activation_arrivals(
    mut rx: tokio::sync::mpsc::Receiver<InterfaceActivationArrival>,
    tx: tokio::sync::mpsc::Sender<daemon::Arrival>,
) {
    while let Some(arrival) = rx.recv().await {
        if tx
            .send(daemon::Arrival {
                artifact: arrival.artifact,
                interface: arrival.interface,
                evidence: arrival.evidence,
                verdict_tx: arrival.verdict_tx,
                retained: arrival.retained,
            })
            .await
            .is_err()
        {
            break;
        }
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let command = args.next();
    if args.next().is_some() {
        return usage();
    }
    match command.as_deref() {
        Some("up") => run_up(),
        Some("bootstrap") => bootstrap(),
        Some("down") => down(),
        Some("restart") => restart(),
        Some("doctor") => block_on(doctor())?,
        Some("project-ee-policies") => project_ee_policies(),
        _ => usage(),
    }
}

fn block_on<F: std::future::Future>(future: F) -> Result<F::Output, Box<dyn std::error::Error>> {
    Ok(tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(future))
}

fn run_up() -> Result<(), Box<dyn std::error::Error>> {
    raise_open_file_limit()?;
    let restart_executable = restart_executable_path()?;
    let restart = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let outcome = runtime.block_on(up(restart.clone()));
    drop(runtime);
    outcome?;
    if restart.load(std::sync::atomic::Ordering::SeqCst) {
        return start_again(&restart_executable);
    }
    Ok(())
}

#[cfg(unix)]
const OPEN_FILE_LIMIT: u64 = 10240;

#[cfg(unix)]
fn raise_open_file_limit() -> Result<(), Box<dyn std::error::Error>> {
    use rustix::process::{getrlimit, setrlimit, Resource, Rlimit};
    let limit = getrlimit(Resource::Nofile);
    let wanted = limit.maximum.map_or(OPEN_FILE_LIMIT, |maximum| maximum.min(OPEN_FILE_LIMIT));
    if limit.current.is_none_or(|current| current >= wanted) {
        return Ok(());
    }
    setrlimit(
        Resource::Nofile,
        Rlimit {
            current: Some(wanted),
            maximum: limit.maximum,
        },
    )
    .map_err(|error| -> Box<dyn std::error::Error> {
        format!(
            "the runtime could not raise its open-file limit from {} to {wanted}: {error}",
            limit.current.unwrap_or_default()
        )
        .into()
    })
}

#[cfg(not(unix))]
fn raise_open_file_limit() -> Result<(), Box<dyn std::error::Error>> {
    Ok(())
}

fn resolve_restart_executable(
    configured_bin: Option<std::ffi::OsString>,
    current_exe: impl FnOnce() -> std::io::Result<PathBuf>,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Some(configured) = configured_bin {
        if !configured.is_empty() {
            let path = PathBuf::from(configured);
            if !path.is_absolute() {
                return Err(format!(
                    "OCTOPUS_RUNTIME_BIN must be an absolute path: {}",
                    path.display()
                )
                .into());
            }
            return Ok(path);
        }
    }
    Ok(current_exe()?)
}

fn restart_executable_path() -> Result<PathBuf, Box<dyn std::error::Error>> {
    resolve_restart_executable(std::env::var_os("OCTOPUS_RUNTIME_BIN"), std::env::current_exe)
}

#[cfg(unix)]
fn start_again(executable: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::unix::process::CommandExt;
    eprintln!(
        "octopus: stopped cleanly; starting again from {}",
        executable.display()
    );
    let error = std::process::Command::new(executable).arg("up").exec();
    Err(format!(
        "the stopped runtime could not start again from '{}': {error}",
        executable.display()
    )
    .into())
}

#[cfg(windows)]
fn start_again(executable: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    let log = octopus_home_dir().join("state").join("runtime.log");
    let output = std::fs::OpenOptions::new().create(true).append(true).open(log)?;
    let child = Command::new(executable)
        .arg("up")
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(output.try_clone()?)
        .stderr(output)
        .spawn()
        .map_err(|error| format!("cannot restart '{}' after clean shutdown: {error}", executable.display()))?;
    eprintln!("octopus: restarting from '{}' as pid {}", executable.display(), child.id());
    Ok(())
}

#[cfg(unix)]
async fn shutdown_signal() {
    let mut terminate =
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(signal) => signal,
            Err(error) => {
                eprintln!("octopus: SIGTERM handler failed to register: {error}");
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
    tokio::select! {
        result = tokio::signal::ctrl_c() => {
            let _ = result;
        }
        _ = terminate.recv() => {}
    }
}

#[cfg(unix)]
fn survive_terminal_hangup(log: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut output = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .open(log)?;
    let inherited = rustix::fs::fstat(rustix::stdio::stdout())?;
    if rustix::fs::FileType::from_raw_mode(inherited.st_mode) == rustix::fs::FileType::RegularFile
        && inherited.st_nlink == 0
    {
        rustix::stdio::dup2_stdout(&output)?;
        rustix::stdio::dup2_stderr(&output)?;
        output.write_all(b"octopus: started again in place; the previous instance's output file is gone, so the runtime writes here\n")?;
    }
    let mut hangup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    tokio::spawn(async move {
        while hangup.recv().await.is_some() {
            let moved = rustix::stdio::dup2_stdout(&output).and_then(|()| rustix::stdio::dup2_stderr(&output));
            let line = match moved {
                Ok(()) => "octopus: launch terminal closed; the runtime keeps running and writes here\n".to_string(),
                Err(error) => format!("octopus: launch terminal closed; output could not move here: {error}\n"),
            };
            let _ = output.write_all(line.as_bytes());
        }
    });
    Ok(())
}

#[cfg(not(unix))]
fn survive_terminal_hangup(_log: &Path) -> Result<(), Box<dyn std::error::Error>> {
    Ok(())
}

#[cfg(windows)]
async fn shutdown_signal() {
    use tokio::signal::windows;
    let registered = || -> std::io::Result<_> {
        Ok((windows::ctrl_c()?, windows::ctrl_break()?, windows::ctrl_close()?,
            windows::ctrl_logoff()?, windows::ctrl_shutdown()?))
    };
    let (mut interrupt, mut stop, mut close, mut logoff, mut shutdown) = match registered() {
        Ok(signals) => signals,
        Err(error) => {
            eprintln!("octopus: Windows console events unavailable: {error}. Use octopus down to stop.");
            return std::future::pending().await;
        }
    };
    tokio::select! {
        _ = interrupt.recv() => {}
        _ = stop.recv() => {}
        _ = close.recv() => {}
        _ = logoff.recv() => {}
        _ = shutdown.recv() => {}
    }
}

fn usage() -> Result<(), Box<dyn std::error::Error>> {
    eprintln!("octopus");
    eprintln!("  up      boot the OS: synchronize the registry, open state, wake every interface");
    eprintln!("  bootstrap initialize an empty Home's registry, host manifest, ledger and bootstrap EEs without starting the daemon");
    eprintln!("  down    stop the running instance cleanly through its control socket");
    eprintln!("  restart stop the running instance cleanly and start it again from its own executable");
    eprintln!("  doctor  scan the active registry and declared life probes without booting");
    eprintln!("  project-ee-policies");
    std::process::exit(2);
}

async fn doctor() -> Result<(), Box<dyn std::error::Error>> {
    let octopus_home = octopus_home_dir();
    let installation_root = runtime_installation_root()?;
    doctor::run(&octopus_home, &installation_root)
        .await
        .map_err(Into::into)
}

fn project_ee_policies() -> Result<(), Box<dyn std::error::Error>> {
    let octopus_home = octopus_home_dir();
    let projection = octopus_app_server::project_ee_policies(
        &octopus_home.join("registry"),
        &octopus_home.join("state").join("ee_instances"),
    )?;
    println!("{}", serde_json::to_string(&projection)?);
    Ok(())
}

fn control_request(
    octopus_home: &Path,
    request: runtime_control::RuntimeControlRequest,
) -> Result<Option<runtime_control::RuntimeControlStatus>, Box<dyn std::error::Error>> {
    match runtime_control::request(octopus_home, request)? {
        runtime_control::Answer::Status(status) => Ok(Some(status)),
        runtime_control::Answer::Unreachable(error) => match runtime_instance::observe(octopus_home) {
            Ok(None) => Ok(None),
            Ok(Some(record)) => Err(format!(
                "octopus pid {} in phase '{}' does not answer its control socket '{}': {error}",
                record.pid,
                record.phase,
                runtime_control::socket_path(octopus_home).display()
            )
            .into()),
            Err(observe_error) => Err(format!(
                "no runtime answers the control socket '{}' ({error}), and the instance lock cannot be observed: {observe_error}",
                runtime_control::socket_path(octopus_home).display()
            )
            .into()),
        },
    }
}

fn down() -> Result<(), Box<dyn std::error::Error>> {
    let octopus_home = octopus_home_dir();
    let mut boot = boot_report::BootReport::new();
    boot.banner("octopus");
    boot.stage("home", octopus_home.display());
    let Some(status) = control_request(&octopus_home, runtime_control::RuntimeControlRequest::Stop)? else {
        boot.stage("instance", "not running");
        return Ok(());
    };
    boot.stage(
        "instance",
        format_args!("pid {} · phase {}", status.pid, status.phase),
    );
    boot.stage("control", "stop accepted");
    runtime_control::await_departure(
        &octopus_home,
        std::time::Instant::now() + std::time::Duration::from_secs(60),
    )?;
    boot.done("stopped", format_args!("· pid {}", status.pid));
    Ok(())
}

fn restart() -> Result<(), Box<dyn std::error::Error>> {
    let octopus_home = octopus_home_dir();
    let mut boot = boot_report::BootReport::new();
    boot.banner("octopus");
    boot.stage("home", octopus_home.display());
    let Some(previous) = control_request(&octopus_home, runtime_control::RuntimeControlRequest::Restart)? else {
        return Err(format!(
            "no Octopus runtime is running for Home '{}'; start it with octopus up",
            octopus_home.display()
        )
        .into());
    };
    boot.stage(
        "instance",
        format_args!("pid {} · phase {}", previous.pid, previous.phase),
    );
    boot.stage("control", "restart accepted");
    let ready = runtime_control::await_successor(
        &octopus_home,
        previous.started_at_unix_ms,
        std::time::Instant::now() + std::time::Duration::from_secs(300),
        |status| boot.stage("instance", format_args!("pid {} · phase {}", status.pid, status.phase)),
    )?;
    boot.done(
        "restarted",
        format_args!(
            "· pid {} · phase {} · started {} (previously pid {}, started {})",
            ready.pid,
            ready.phase,
            ready.started_at_unix_ms,
            previous.pid,
            previous.started_at_unix_ms
        ),
    );
    Ok(())
}

struct BootstrappedHome {
    registry_root_path: PathBuf,
    durable_root: PathBuf,
    runs_dir: PathBuf,
    ee_instances_dir: PathBuf,
    interface_artifact_root: PathBuf,
    copied: usize,
}

fn bootstrap_home_storage(
    octopus_home: &Path,
    source_registry_root: &Path,
    durable_root: &Path,
    boot: &mut boot_report::BootReport,
    mut on_phase: impl FnMut(&str) -> Result<(), Box<dyn std::error::Error>>,
    cancelled: impl Fn() -> bool,
) -> Result<Option<BootstrappedHome>, Box<dyn std::error::Error>> {
    boot.stage(
        "registry",
        format_args!(
            "opening Home registry with source {}",
            source_registry_root.display()
        ),
    );
    let registry_install = registry_install::install_registry_with_progress(
        source_registry_root,
        &octopus_home.join("registry"),
        &mut |event| match event {
            registry_install::RegistrySyncProgress::Scanned { files } => {
                boot.stage("registry", format_args!("{files} source descriptors"));
            }
            registry_install::RegistrySyncProgress::Applying {
                done,
                total,
                relative,
            } => {
                boot.progress("registry", done, total, relative);
            }
        },
    )?;
    if cancelled() {
        return Ok(None);
    }
    let registry_root_path = registry_install.root;
    on_phase("registry_ready")?;
    boot.stage(
        "registry",
        format_args!(
            "ready at {} · installed {} files",
            registry_root_path.display(),
            registry_install.copied
        ),
    );
    octopus_file_storage::publication::create_dir_all(durable_root)?;
    let durable_root = canonical_local_path(durable_root)?;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(durable_root.join("movements.jsonl"))?;
    let _blobs = DurableBlobs::open(durable_root.join("blobs"))?;
    let state_root = octopus_home.join("state");
    boot.stage("state", format_args!("opening {}", state_root.display()));
    let default_runs_dir = state_root.join("runs");
    let default_ee_instances_dir = state_root.join("ee_instances");
    let interface_artifact_root = state_root.join("interface-artifacts");
    let source_root = source_registry_root
        .parent()
        .ok_or("source registry root has no parent")?;
    let host_roots = daemon::ensure_host_manifest(
        octopus_home,
        &registry_root_path,
        source_root,
        &default_runs_dir,
        &default_ee_instances_dir,
    )?;
    on_phase("state_ready")?;
    let runs_dir = host_roots
        .get("run_records_root")
        .ok_or("host.json resolved no run_records_root")?
        .to_path_buf();
    octopus_file_storage::publication::create_dir_all(&runs_dir)?;
    let runs_dir = canonical_local_path(runs_dir)?;
    let ee_instances_dir = host_roots
        .get("ee_instances_root")
        .ok_or("host.json resolved no ee_instances_root")?
        .to_path_buf();
    bootstrap_ees::ensure_bootstrap_ee_instances(&registry_root_path, &ee_instances_dir)
        .map_err(std::io::Error::other)?;
    let ee_instances_dir = canonical_local_path(ee_instances_dir)?;
    octopus_file_storage::publication::create_dir_all(&interface_artifact_root)?;
    let interface_artifact_root = canonical_local_path(interface_artifact_root)?;
    Ok(Some(BootstrappedHome {
        registry_root_path,
        durable_root,
        runs_dir,
        ee_instances_dir,
        interface_artifact_root,
        copied: registry_install.copied,
    }))
}

fn bootstrap() -> Result<(), Box<dyn std::error::Error>> {
    let octopus_home = octopus_home_dir();
    let mut boot = boot_report::BootReport::new();
    boot.banner("octopus");
    boot.stage("home", octopus_home.display());
    let mut runtime_instance = runtime_instance::RuntimeInstance::acquire(&octopus_home)?;
    #[cfg(windows)]
    octopus_file_storage::windows::prepare_publication_lock(&octopus_home)?;
    runtime_instance.set_phase("installing_registry")?;
    let runtime_installation_root = runtime_installation_root()?;
    let source_registry_root = installed_source_registry_root(&runtime_installation_root)?;
    let durable_root = spine_durable_root();
    let Some(home) = bootstrap_home_storage(
        &octopus_home,
        &source_registry_root,
        &durable_root,
        &mut boot,
        |phase| runtime_instance.set_phase(phase),
        || false,
    )?
    else {
        return Ok(());
    };
    boot.done(
        "bootstrapped",
        format_args!(
            "· registry {} ({} files installed) · state {}",
            home.registry_root_path.display(),
            home.copied,
            home.ee_instances_dir.display()
        ),
    );
    drop(runtime_instance);
    Ok(())
}

async fn up(restart: Arc<std::sync::atomic::AtomicBool>) -> Result<(), Box<dyn std::error::Error>> {
    let octopus_home = octopus_home_dir();
    let mut boot = boot_report::BootReport::new();
    boot.banner("octopus");
    boot.stage("home", octopus_home.display());
    let cancel = CancellationToken::new();
    let cancel_for_signal = cancel.clone();
    let _shutdown_signal_task = tokio::spawn(async move {
        shutdown_signal().await;
        eprintln!("octopus: shutdown signal received — cancelling the daemon cleanly");
        cancel_for_signal.cancel();
    });
    let mut runtime_instance = runtime_instance::RuntimeInstance::acquire(&octopus_home)?;
    #[cfg(windows)]
    octopus_file_storage::windows::prepare_publication_lock(&octopus_home)?;
    survive_terminal_hangup(&octopus_home.join("state").join("runtime-instance").join("output.log"))?;
    let runtime_control = runtime_control::RuntimeControl::bind(&octopus_home)?;
    let interface_failure_status = runtime_control.interface_failures();
    boot.stage("control", runtime_control.path().display());
    let _runtime_control_thread =
        runtime_control.serve_on_own_thread(octopus_home.clone(), cancel.clone(), restart)?;
    if cancel.is_cancelled() {
        return Ok(());
    }
    runtime_instance.set_phase("installing_registry")?;
    let runtime_installation_root = runtime_installation_root()?;
    let source_registry_root = installed_source_registry_root(&runtime_installation_root)?;
    let durable_root = spine_durable_root();
    let Some(bootstrapped) = bootstrap_home_storage(
        &octopus_home,
        &source_registry_root,
        &durable_root,
        &mut boot,
        |phase| runtime_instance.set_phase(phase),
        || cancel.is_cancelled(),
    )?
    else {
        return Ok(());
    };
    let BootstrappedHome {
        registry_root_path,
        durable_root,
        runs_dir,
        ee_instances_dir,
        interface_artifact_root,
        ..
    } = bootstrapped;
    let blobs: octopus_app_server::SharedBlobs = Arc::new(std::sync::Mutex::new(
        DurableBlobs::open(durable_root.join("blobs"))?,
    ));

    let (arrivals_tx, arrivals_rx) = tokio::sync::mpsc::channel::<daemon::Arrival>(64);
    let (activation_arrivals_tx, activation_arrivals_rx) =
        tokio::sync::mpsc::channel::<InterfaceActivationArrival>(64);
    let (emissions_tx, emissions_rx) = tokio::sync::mpsc::channel::<SystemInterfaceEmission>(64);
    if cancel.is_cancelled() {
        return Ok(());
    }

    let local = tokio::task::LocalSet::new();
    local
        .run_until(async move {
            let activation_arrival_forwarder_task = tokio::task::spawn_local(
                forward_interface_activation_arrivals(activation_arrivals_rx, arrivals_tx),
            );
            let cancel_after_daemon = cancel.clone();
            let (ready_tx, mut ready_rx) = tokio::sync::oneshot::channel();
            let (daemon_boot_tx, mut daemon_boot_rx) = tokio::sync::mpsc::unbounded_channel();
            let daemon_durable_root = durable_root.clone();
            let daemon_registry_root = registry_root_path.clone();
            let daemon_cancel = cancel.clone();
            let (movement_wakes, movement_wake_rx) = octopus_interface_transport::interface_movement_wakes();
            let mut daemon_task = tokio::task::spawn_local(async move {
                daemon::run_daemon_on_dirs(
                    &daemon_durable_root,
                    daemon_registry_root,
                    interface_artifact_root,
                    runs_dir,
                    ee_instances_dir,
                    blobs,
                    arrivals_rx,
                    emissions_rx,
                    daemon_cancel,
                    Some(ready_tx),
                    Some(daemon_boot_tx),
                    Some(movement_wakes),
                )
                .await
                .map_err(|error| error.to_string())
            });
            let startup_result: Result<Option<octopus_interface_transport::BootMovementFrontier>, Box<dyn std::error::Error>> = loop {
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break Ok(None),
                    Some(event) = daemon_boot_rx.recv() => report_daemon_boot_event(&mut boot, event),
                    readiness = &mut ready_rx => break match readiness {
                        Ok(frontier) => Ok(Some(frontier)),
                        Err(_) => match (&mut daemon_task).await {
                            Ok(Ok(())) => Err("daemon stopped before completing initialization".into()),
                            Ok(Err(error)) => Err(error.into()),
                            Err(error) => Err(std::io::Error::other(format!(
                                "daemon task failed before completing initialization: {error}"
                            )).into()),
                        },
                    },
                    result = &mut daemon_task => break match result {
                        Ok(Ok(())) => Err("daemon stopped before completing initialization".into()),
                        Ok(Err(error)) => Err(error.into()),
                        Err(error) => Err(std::io::Error::other(format!(
                            "daemon task failed before completing initialization: {error}"
                        )).into()),
                    },
                }
            };
            if !matches!(startup_result, Ok(None)) {
                while let Some(event) = daemon_boot_rx.recv().await {
                    report_daemon_boot_event(&mut boot, event);
                }
            }
            let daemon_ready = match startup_result {
                Ok(ready) => ready,
                Err(error) => {
                    cancel_after_daemon.cancel();
                    activation_arrival_forwarder_task.abort();
                    return Err(error);
                }
            };
            if daemon_ready.is_none() {
                let daemon_result = daemon_task.await;
                activation_arrival_forwarder_task.abort();
                return match daemon_result {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(error)) => Err(error.into()),
                    Err(error) => Err(std::io::Error::other(format!(
                        "daemon task failed during initialization cleanup: {error}"
                    ))
                    .into()),
                };
            }

            boot.stage("interfaces", "discovering descriptor-owned life processes");
            let mut report_interface_boot = |event| match event {
                InterfaceBootEvent::Discovered { total } => {
                    boot.stage("interfaces", format_args!("lifting {total} descriptor-owned life process(es)"));
                }
                InterfaceBootEvent::Ready {
                    interface,
                    completed,
                    total,
                } => boot.progress(
                    "interfaces",
                    completed,
                    total,
                    &format!("{} ready", interface.as_str()),
                ),
                InterfaceBootEvent::Failed {
                    interface,
                    completed,
                    total,
                    ..
                } => boot.progress(
                    "interfaces",
                    completed,
                    total,
                    &format!("{} in coma", interface.as_str()),
                ),
            };
            let interface_activation_reconciler = match prepare_interface_activation_reconciler(
                registry_root_path,
                runtime_installation_root,
                activation_arrivals_tx,
                emissions_tx,
                cancel.clone(),
                octopus_home,
                Some(durable_root.clone()),
                daemon_ready.map(|frontier| (frontier, movement_wake_rx)),
                Some(&mut report_interface_boot),
            )
            .await
            {
                Ok(reconciler) => reconciler,
                Err(error) => {
                    let shutdown_requested = cancel.is_cancelled();
                    cancel_after_daemon.cancel();
                    let daemon_result = daemon_task.await;
                    activation_arrival_forwarder_task.abort();
                    if shutdown_requested {
                        return match daemon_result {
                            Ok(Ok(())) => Ok(()),
                            Ok(Err(error)) => Err(error.into()),
                            Err(error) => Err(std::io::Error::other(format!(
                                "daemon task failed during interface cleanup: {error}"
                            ))
                            .into()),
                        };
                    }
                    return Err(error);
                }
            };
            let initial_interface_lives = interface_activation_reconciler.initial_task_count;
            interface_failure_status
                .set(interface_activation_reconciler.reconciler.observe_failures())
                .map_err(|_| "interface failure status was already registered")?;
            let initial_interface_failures = interface_activation_reconciler.initial_failures.len();
            for (interface, error) in &interface_activation_reconciler.initial_failures {
                eprintln!(
                    "interface '{}' is in coma after runtime initialization; the host retries its life with backoff: {error}",
                    interface.as_str()
                );
            }
            let activation_reconciler = interface_activation_reconciler.reconciler;
            let activation_reconciler_task = tokio::task::spawn_local(activation_reconciler.run());

            if cancel.is_cancelled() {
                let daemon_result = daemon_task.await;
                let activation_result = activation_reconciler_task.await;
                activation_arrival_forwarder_task.abort();
                if let Err(error) = activation_result {
                    return Err(std::io::Error::other(format!(
                        "interface lifecycle cleanup task failed: {error}"
                    ))
                    .into());
                }
                return match daemon_result {
                    Ok(Ok(())) => Ok(()),
                    Ok(Err(error)) => Err(error.into()),
                    Err(error) => Err(std::io::Error::other(format!(
                        "daemon task failed during interface cleanup: {error}"
                    ))
                    .into()),
                };
            }

            if let Err(error) = runtime_instance.set_phase("ready") {
                cancel_after_daemon.cancel();
                let _ = daemon_task.await;
                let _ = activation_reconciler_task.await;
                activation_arrival_forwarder_task.abort();
                return Err(error);
            }
            boot.stage(
                "interfaces",
                format_args!(
                    "{initial_interface_lives} descriptor-owned life process(es) awake · {initial_interface_failures} in coma"
                ),
            );
            boot.done(
                "ready",
                format_args!(
                    "· durable {} · octopus down stops it · octopus restart restarts it",
                    durable_root.display()
                ),
            );
            let result: Result<(), Box<dyn std::error::Error>> = match daemon_task.await {
                Ok(Ok(())) => Ok(()),
                Ok(Err(error)) => Err(error.into()),
                Err(error) => {
                    Err(std::io::Error::other(format!("daemon task failed: {error}")).into())
                }
            };
            cancel_after_daemon.cancel();
            if let Err(error) = activation_reconciler_task.await {
                activation_arrival_forwarder_task.abort();
                return Err(std::io::Error::other(format!(
                    "interface lifecycle cleanup task failed: {error}"
                ))
                .into());
            }
            activation_arrival_forwarder_task.abort();
            result
        })
        .await?;
    Ok(())
}

fn report_daemon_boot_event(boot: &mut boot_report::BootReport, event: daemon::DaemonBootEvent) {
    match event {
        daemon::DaemonBootEvent::LedgerOpening { path } => {
            boot.stage("ledger", format_args!("opening {}", path.display()));
        }
        daemon::DaemonBootEvent::LedgerProjected {
            movements,
            unique_grants,
        } => boot.stage(
            "ledger",
            format_args!("{movements} movements · {unique_grants} unique grants verified"),
        ),
        daemon::DaemonBootEvent::SpineOpening => {
            boot.stage("spine", "opening embedded runtime");
        }
        daemon::DaemonBootEvent::SpineReady => {
            boot.stage("spine", "embedded runtime ready");
        }
        daemon::DaemonBootEvent::CheckpointsReconstructing => {
            boot.stage("checkpoints", "reconstructing durable admissions");
        }
        daemon::DaemonBootEvent::CheckpointsReconstructed => {
            boot.stage("checkpoints", "durable admissions reconstructed");
        }
        daemon::DaemonBootEvent::OutboundTailRecovering => {
            boot.stage("recovery", "checking durable outbound tail");
        }
        daemon::DaemonBootEvent::OutboundTailRecovered {
            movements,
            hydrated_rows,
        } => boot.stage(
            "recovery",
            format_args!("{movements} outbound tail movement(s) restored · {hydrated_rows} exact row(s) decoded"),
        ),
        daemon::DaemonBootEvent::SpotlightOpening => {
            boot.stage("spotlight", "verifying movement index");
        }
        daemon::DaemonBootEvent::SpotlightReady { indexed_movements } => match indexed_movements {
            Some(count) => boot.stage("spotlight", format_args!("{count} movements indexed")),
            None => boot.stage("spotlight", "unavailable · JSONL remains authoritative"),
        },
        daemon::DaemonBootEvent::StateRebuilding => {
            boot.stage("state", "rebuilding durable run and EE projection");
        }
        daemon::DaemonBootEvent::StateRebuilt {
            durable_runs,
            ee_scopes,
        } => boot.stage(
            "state",
            format_args!("{durable_runs} durable run(s) · {ee_scopes} EE scope(s)"),
        ),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::resolve_restart_executable;
    use std::ffi::OsString;
    use std::path::PathBuf;

    #[test]
    fn restart_executable_prefers_absolute_runtime_bin() {
        let resolved = resolve_restart_executable(
            Some(OsString::from("/opt/octopus/current/bin/octopus")),
            || Ok(PathBuf::from("/opt/octopus/releases/prev/bin/octopus")),
        )
        .expect("absolute OCTOPUS_RUNTIME_BIN should resolve");
        assert_eq!(resolved, PathBuf::from("/opt/octopus/current/bin/octopus"));
    }

    #[test]
    fn restart_executable_rejects_relative_runtime_bin() {
        let error = resolve_restart_executable(
            Some(OsString::from("bin/octopus")),
            || Ok(PathBuf::from("/opt/octopus/current/bin/octopus")),
        )
        .expect_err("relative OCTOPUS_RUNTIME_BIN must fail closed");
        assert!(error
            .to_string()
            .contains("OCTOPUS_RUNTIME_BIN must be an absolute path"));
    }

    #[test]
    fn restart_executable_falls_back_to_initial_current_exe() {
        let resolved = resolve_restart_executable(None, || {
            Ok(PathBuf::from("/srv/octopus/runtime/bin/octopus"))
        })
        .expect("missing OCTOPUS_RUNTIME_BIN should use initial current_exe");
        assert_eq!(resolved, PathBuf::from("/srv/octopus/runtime/bin/octopus"));
    }
}

#[cfg(test)]
mod bootstrap_tests {
    #[test]
    fn offline_home_bootstrap_initializes_empty_home_idempotently_without_daemon() {
        let temp = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(temp.path()).unwrap();
        let source_registry = root.join("dist/registry");
        let home = root.join("Рабочая среда");
        #[cfg(windows)]
        {
            std::fs::create_dir(&home).unwrap();
            octopus_file_storage::windows::prepare_publication_lock(&home).unwrap();
        }
        std::fs::create_dir_all(source_registry.join("ee_template/existence")).unwrap();
        std::fs::create_dir_all(source_registry.join("ee_template/project")).unwrap();
        std::fs::create_dir_all(source_registry.join("interface")).unwrap();
        std::fs::create_dir_all(source_registry.join("tool")).unwrap();
        std::fs::write(
            source_registry.join(".octopus-source.json"),
            r#"{"schema_version":1,"id":"test-bootstrap-source"}"#,
        )
        .unwrap();
        std::fs::write(
            source_registry.join("ee_template/existence/ee_template.json"),
            r#"{"id":"existence","goal_class":"existence","allowed_interfaces":null,"allowed_worker_environment_kinds":["system_room"],"allowed_child_ee_templates":["project"],"bootstrap_root":true,"allowed_root_slots":["run_records_root","ee_instances_root"]}"#,
        )
        .unwrap();
        std::fs::write(
            source_registry.join("ee_template/project/ee_template.json"),
            r#"{"id":"project","goal_class":"project","allowed_interfaces":null,"allowed_worker_environment_kinds":["system_room"],"allowed_child_ee_templates":[],"bootstrap_root":false,"allowed_root_slots":["run_records_root","ee_instances_root"]}"#,
        )
        .unwrap();

        let mut boot = super::boot_report::BootReport::new();
        let first = super::bootstrap_home_storage(
            &home,
            &source_registry,
            &home.join("ledger"),
            &mut boot,
            |_| Ok(()),
            || false,
        )
        .unwrap()
        .expect("bootstrap should complete");
        assert_eq!(first.copied, 2);
        #[cfg(windows)]
        {
            let local = octopus_file_storage::windows::normalize(&home).unwrap();
            assert_eq!(first.registry_root_path, local.join("registry"));
            assert_eq!(first.runs_dir, local.join("state/runs"));
            assert_eq!(first.ee_instances_dir, local.join("state/ee_instances"));
            let target = home.join("state/проверка");
            let receipt = octopus_file_storage::publication::publish(
                &target, "bootstrap-target", None, b"test",
            ).unwrap();
            assert!(receipt.matches_target(&target));
            assert!(receipt.matches_target(&local.join("state/проверка")));
            assert!(!receipt.matches_target(&home.join("state/другой")));
            assert!(!receipt.matches_target(std::path::Path::new(r"\\server\share\проверка")));
            assert_eq!(
                octopus_file_storage::publication::read_receipt(&target, "bootstrap-target").unwrap(),
                Some(receipt),
            );
        }
        assert!(home.join("registry/.octopus-source-manifest.json").is_file());
        assert!(home.join("registry/ee_template/existence/ee_template.json").is_file());
        assert!(home.join("registry/ee_template/project/ee_template.json").is_file());
        assert!(home.join("host.json").is_file());
        assert!(home.join("ledger/movements.jsonl").is_file());
        assert!(home.join("state/runs").is_dir());
        assert!(home.join("state/ee_instances/ee_existence.json").is_file());
        assert!(home.join("state/interface-artifacts").is_dir());
        assert!(!home.join("state/runtime-instance").exists());

        let second = super::bootstrap_home_storage(
            &home,
            &source_registry,
            &home.join("ledger"),
            &mut boot,
            |_| Ok(()),
            || false,
        )
        .unwrap()
        .expect("second bootstrap should complete");
        assert_eq!(second.copied, 0);
    }
}
