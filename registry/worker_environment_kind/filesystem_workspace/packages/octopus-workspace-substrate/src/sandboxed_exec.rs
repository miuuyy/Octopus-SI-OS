use std::collections::VecDeque;
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "macos"))]
use std::process::Child;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use octopus_descriptors::ProcessSandboxMode;
use octopus_worker_env::{
    AbsPath, CapturedExecFailure, ExecOutput, ProjectedSandbox, WorkerEnvError,
};

#[cfg(any(target_os = "linux", windows))]
use octopus_worker_env::NetworkCeiling;
#[cfg(windows)]
use octopus_verifiers::windows_process::ProcessJob;

pub fn sandboxed_room_process_argv(
    sandbox: &ProjectedSandbox,
    sandbox_mode: ProcessSandboxMode,
    cwd: &AbsPath,
    argv: Vec<String>,
) -> Result<Vec<String>, WorkerEnvError> {
    if argv.is_empty() {
        return Err(WorkerEnvError::ExecFailed("empty argv".into()));
    }
    sandbox.authorize_read(cwd)?;
    if sandbox.grants_whole_host() {
        return Ok(argv);
    }
    match sandbox_mode {
        ProcessSandboxMode::Disabled => Ok(argv),
        ProcessSandboxMode::Enforced => platform_sandboxed_room_process_argv(sandbox, cwd, argv),
    }
}

pub(crate) fn sandboxed_tmp_dir(sandbox: &ProjectedSandbox, cwd: &AbsPath) -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [std::env::temp_dir()];
    #[cfg(unix)]
    let candidates = [PathBuf::from("/private/tmp"), PathBuf::from("/tmp")];
    for candidate in candidates {
        if let Ok(canonical) = octopus_file_storage::canonicalize(candidate)
            && canonical != Path::new("/")
            && let Ok(abs) = AbsPath::new(&canonical)
            && sandbox.authorize_write(&abs).is_ok()
        {
            return Some(canonical);
        }
    }
    if cwd.as_path() != Path::new("/") && sandbox.authorize_write(cwd).is_ok() {
        return Some(cwd.as_path().to_path_buf());
    }
    sandbox
        .writable_roots()
        .iter()
        .find(|root| root.as_path() != Path::new("/") && sandbox.authorize_write(root).is_ok())
        .map(|root| root.as_path().to_path_buf())
}

fn set_tmp_dir(command: &mut Command, tmp_dir: Option<&Path>) {
    for name in ["TMPDIR", "TMP", "TEMP"] {
        match tmp_dir {
            Some(dir) => command.env(name, dir),
            None => command.env_remove(name),
        };
    }
}

#[cfg(target_os = "linux")]
fn platform_sandboxed_room_process_argv(
    sandbox: &ProjectedSandbox,
    _cwd: &AbsPath,
    argv: Vec<String>,
) -> Result<Vec<String>, WorkerEnvError> {
    use octopus_verifiers::process_authority::linux::{LinuxRoomPolicy, PLATFORM_EXECUTABLE};
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::symlink_metadata(PLATFORM_EXECUTABLE).map_err(|error| {
        WorkerEnvError::ExecFailed(format!("Linux process-authority component is unavailable: {error}; install it as described in docs/linux.md"))
    })?;
    if !metadata.is_file()
        || metadata.uid() != 0
        || metadata.mode() & 0o022 != 0
        || metadata.mode() & 0o111 == 0
    {
        return Err(WorkerEnvError::ExecFailed(
            "Linux process-authority component is not a protected root-owned executable".into(),
        ));
    }
    let policy = LinuxRoomPolicy {
        readable: sandbox
            .readable_roots()
            .iter()
            .map(|root| root.as_path().to_path_buf())
            .collect(),
        writable: sandbox
            .writable_roots()
            .iter()
            .map(|root| root.as_path().to_path_buf())
            .collect(),
        read_only: sandbox
            .read_only_subpaths()
            .iter()
            .map(|root| root.as_path().to_path_buf())
            .collect(),
        allow_network: sandbox.network() == NetworkCeiling::Full,
    };
    let policy = serde_json::to_string(&policy)
        .map_err(|error| WorkerEnvError::ExecFailed(error.to_string()))?;
    let mut process_argv = vec![
        PLATFORM_EXECUTABLE.into(),
        "exec".into(),
        policy,
        "--".into(),
    ];
    process_argv.extend(argv);
    Ok(process_argv)
}

#[cfg(target_os = "macos")]
fn platform_sandboxed_room_process_argv(
    sandbox: &ProjectedSandbox,
    cwd: &AbsPath,
    argv: Vec<String>,
) -> Result<Vec<String>, WorkerEnvError> {
    let profile = crate::permission_profile_for_projected_sandbox(sandbox, cwd.as_path()).map_err(
        |error| WorkerEnvError::ExecFailed(format!("sandbox floor translation failed: {error}")),
    )?;
    let (file_system_sandbox_policy, network_sandbox_policy) = profile.to_runtime_permissions();
    let seatbelt_argv = crate::seatbelt::create_seatbelt_command_args(
        crate::seatbelt::CreateSeatbeltCommandArgsParams {
            command: argv,
            file_system_sandbox_policy: &file_system_sandbox_policy,
            network_sandbox_policy,
            sandbox_policy_cwd: cwd.as_path(),
            enforce_managed_network: false,
            environment_id: None,
            network: None,
            extra_allow_unix_sockets: &[],
        },
    )
    .map_err(|error| {
        WorkerEnvError::ExecFailed(format!("seatbelt policy build failed: {error}"))
    })?;
    let mut process_argv = vec![crate::seatbelt::MACOS_PATH_TO_SEATBELT_EXECUTABLE.to_string()];
    process_argv.extend(seatbelt_argv);
    Ok(process_argv)
}

#[cfg(windows)]
fn platform_sandboxed_room_process_argv(
    sandbox: &ProjectedSandbox,
    cwd: &AbsPath,
    argv: Vec<String>,
) -> Result<Vec<String>, WorkerEnvError> {
    octopus_verifiers::windows_process::room_argv(
        sandbox.readable_roots().iter().map(|root| root.as_path().to_owned()).collect(),
        sandbox.writable_roots().iter().map(|root| root.as_path().to_owned()).collect(),
        sandbox.read_only_subpaths().iter().map(|root| root.as_path().to_owned()).collect(),
        sandbox.network() == NetworkCeiling::Full,
        cwd.as_path(),
        argv,
    )
    .map_err(WorkerEnvError::ExecFailed)
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
fn platform_sandboxed_room_process_argv(
    _sandbox: &ProjectedSandbox,
    _cwd: &AbsPath,
    _argv: Vec<String>,
) -> Result<Vec<String>, WorkerEnvError> {
    Err(WorkerEnvError::ExecFailed(
        "sandboxed room exec has no platform floor here; refusing to run unsandboxed \
         (fail-closed)"
            .into(),
    ))
}

pub fn run_sandboxed_in_room(
    sandbox: &ProjectedSandbox,
    sandbox_mode: ProcessSandboxMode,
    cwd: &AbsPath,
    argv: Vec<String>,
    timeout: Duration,
    max_output_bytes: usize,
    cancelled: &AtomicBool,
) -> Result<ExecOutput, WorkerEnvError> {
    let process_argv = sandboxed_room_process_argv(sandbox, sandbox_mode, cwd, argv)?;
    let (program, process_args) = process_argv
        .split_first()
        .ok_or_else(|| WorkerEnvError::ExecFailed("sandbox floor produced empty argv".into()))?;
    #[cfg(windows)]
    let executable = octopus_exec::resolve_windows_program(
        program.as_ref(),
        cwd.as_path(),
        std::env::var_os("PATH").as_deref(),
    )
    .map_err(|error| WorkerEnvError::ExecFailed(error.to_string()))?;
    #[cfg(not(windows))]
    let executable = program;
    let tmp_dir = sandboxed_tmp_dir(sandbox, cwd);
    let mut command = Command::new(executable);
    command.args(process_args).current_dir(cwd.as_path());
    set_tmp_dir(&mut command, tmp_dir.as_deref());
    run_bounded_command(
        command,
        timeout,
        max_output_bytes,
        &format!("command under {program} (sandbox_mode={sandbox_mode:?})"),
        cancelled,
    )
}

const COMMAND_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

fn run_bounded_command(
    mut command: Command,
    timeout: Duration,
    max_output_bytes: usize,
    action: &str,
    cancelled: &AtomicBool,
) -> Result<ExecOutput, WorkerEnvError> {
    if timeout.is_zero() || max_output_bytes == 0 {
        return Err(WorkerEnvError::ExecFailed(format!(
            "{action} requires positive timeout and output ceilings"
        )));
    }
    if cancelled.load(Ordering::Acquire) {
        return Err(WorkerEnvError::ExecFailedWithOutput {
            reason: format!("{action} cancelled before spawn"),
            captured: Box::new(CapturedExecFailure {
                output: ExecOutput {
                    exit_code: -1,
                    stdout: Vec::new(),
                    stderr: Vec::new(),
                    stdout_total_bytes: 0,
                    stderr_total_bytes: 0,
                    duration: Duration::ZERO,
                    timed_out: false,
                    stdout_truncated: false,
                    stderr_truncated: false,
                },
                exit_observed: false,
                stdout_complete: true,
                stderr_complete: true,
                cancelled: true,
                cleanup_errors: Vec::new(),
            }),
        });
    }
    #[cfg(windows)]
    let job = ProcessJob::new().map_err(|error| {
        WorkerEnvError::ExecFailed(format!("{action} could not create a process job: {error}"))
    })?;
    configure_process_group(&mut command);
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            WorkerEnvError::ExecFailed(format!("{action} failed to spawn: {error}"))
        })?;
    #[cfg(windows)]
    if let Err(error) = job.assign_and_resume(&child) {
        let died = child.kill().and_then(|_| child.wait());
        return Err(WorkerEnvError::ExecFailed(format!(
            "{action} could not start in its process job: {error}, suspended root termination: {died:?}"
        )));
    }
    let started = Instant::now();
    let mut stdout = CommandCapture::new(child.stdout.take(), max_output_bytes);
    let mut stderr = CommandCapture::new(child.stderr.take(), max_output_bytes);
    let mut owned = OwnedCommand {
        #[cfg(target_os = "macos")]
        group: octopus_util_pty::owned_process_group::OwnedProcessGroup::from_child(child),
        #[cfg(all(unix, not(target_os = "macos")))]
        process_group: child.id(),
        #[cfg(windows)]
        job,
        #[cfg(not(target_os = "macos"))]
        child,
        cleaned: false,
    };
    let mut reason = None;
    let mut timed_out = false;
    let mut was_cancelled = false;
    let mut status = None;
    loop {
        let progressed = stdout.drain_ready() | stderr.drain_ready();
        if let Some(error) = stdout.error.as_ref() {
            reason = Some(format!("{action} stdout capture failed: {error}"));
            break;
        }
        if let Some(error) = stderr.error.as_ref() {
            reason = Some(format!("{action} stderr capture failed: {error}"));
            break;
        }
        if cancelled.load(Ordering::Acquire) {
            was_cancelled = true;
            reason = Some(format!(
                "{action} cancelled; effects already performed are not rolled back"
            ));
            break;
        }
        match owned.observe_exit() {
            Ok(Some(observed)) => {
                status = Some(observed);
                break;
            }
            Ok(None) => {}
            Err(error) => {
                reason = Some(format!("{action} status inspection failed: {error}"));
                break;
            }
        }
        if started.elapsed() >= timeout {
            timed_out = true;
            break;
        }
        if !progressed {
            if let Err(error) = wait_for_capture(&stdout, &stderr) {
                reason = Some(format!("{action} pipe readiness failed: {error}"));
                break;
            }
        }
    }
    let mut cleanup_errors = Vec::new();
    if let Err(error) = owned.kill_group() {
        cleanup_errors.push(format!("process-group termination failed: {error}"));
    }
    if status.is_none() {
        if let Err(error) = owned.kill_root() {
            cleanup_errors.push(format!("child termination failed: {error}"));
        }
    }
    let cleanup_started = Instant::now();
    let mut group_exited = false;
    let mut wait_error = None;
    let mut group_error = None;
    loop {
        let progressed = stdout.drain_ready() | stderr.drain_ready();
        if status.is_none() {
            match owned.observe_exit() {
                Ok(observed) => status = observed,
                Err(error) => {
                    wait_error.get_or_insert_with(|| error.to_string());
                }
            }
        }
        match owned.group_has_exited() {
            Ok(exited) => group_exited = exited,
            Err(error) => {
                group_error.get_or_insert_with(|| error.to_string());
            }
        }
        if status.is_some() && group_exited && stdout.finished() && stderr.finished() {
            break;
        }
        if cleanup_started.elapsed() >= COMMAND_CLEANUP_TIMEOUT {
            break;
        }
        if !progressed {
            if let Err(error) = wait_for_capture(&stdout, &stderr) {
                cleanup_errors.push(format!("pipe readiness failed during cleanup: {error}"));
                break;
            }
        }
    }
    if let Some(error) = wait_error {
        cleanup_errors.push(format!("child reap failed: {error}"));
    }
    if let Some(error) = group_error {
        cleanup_errors.push(format!("process-group inspection failed: {error}"));
    }
    if status.is_none() {
        cleanup_errors.push("child exit was not observed before cleanup deadline".to_string());
    }
    if !group_exited {
        cleanup_errors
            .push("process-group exit was not observed before cleanup deadline".to_string());
    }
    stdout.finish_capture();
    stderr.finish_capture();
    for (stream, error) in [("stdout", &stdout.error), ("stderr", &stderr.error)] {
        if let Some(error) = error {
            cleanup_errors.push(format!("{stream} capture incomplete: {error}"));
        }
    }
    owned.cleaned = status.is_some() && group_exited;
    let stdout_complete = stdout.eof;
    let stderr_complete = stderr.eof;
    let (stdout, stdout_total_bytes) = stdout.output.finish();
    let (stderr, stderr_total_bytes) = stderr.output.finish();
    let output = ExecOutput {
        exit_code: status.as_ref().and_then(ExitStatus::code).unwrap_or(-1),
        stdout_truncated: stdout_total_bytes > stdout.len(),
        stderr_truncated: stderr_total_bytes > stderr.len(),
        stdout,
        stderr,
        stdout_total_bytes,
        stderr_total_bytes,
        duration: started.elapsed(),
        timed_out,
    };
    if reason.is_some() || !cleanup_errors.is_empty() {
        let mut reason = reason.unwrap_or_else(|| format!("{action} cleanup failed"));
        if !cleanup_errors.is_empty() {
            reason.push_str("; ");
            reason.push_str(&cleanup_errors.join("; "));
        }
        return Err(WorkerEnvError::ExecFailedWithOutput {
            reason,
            captured: Box::new(CapturedExecFailure {
                output,
                exit_observed: status.is_some(),
                stdout_complete,
                stderr_complete,
                cancelled: was_cancelled,
                cleanup_errors,
            }),
        });
    }
    Ok(output)
}

struct OwnedCommand {
    #[cfg(target_os = "macos")]
    group: octopus_util_pty::owned_process_group::OwnedProcessGroup,
    #[cfg(not(target_os = "macos"))]
    child: Child,
    #[cfg(all(unix, not(target_os = "macos")))]
    process_group: u32,
    #[cfg(windows)]
    job: ProcessJob,
    cleaned: bool,
}

impl OwnedCommand {
    fn observe_exit(&mut self) -> std::io::Result<Option<ExitStatus>> {
        #[cfg(target_os = "macos")]
        { self.group.root_exit_status() }
        #[cfg(not(target_os = "macos"))]
        { self.child.try_wait() }
    }

    fn kill_group(&self) -> std::io::Result<()> {
        #[cfg(target_os = "macos")]
        { self.group.signal(libc::SIGKILL).map(|_| ()) }
        #[cfg(all(unix, not(target_os = "macos")))]
        { kill_command_group(self.process_group) }
        #[cfg(windows)]
        { self.job.terminate(1) }
    }

    fn kill_root(&mut self) -> std::io::Result<()> {
        #[cfg(target_os = "macos")]
        { self.group.kill_root() }
        #[cfg(not(target_os = "macos"))]
        { self.child.kill() }
    }

    fn group_has_exited(&self) -> std::io::Result<bool> {
        #[cfg(target_os = "macos")]
        { self.group.reap_if_finished() }
        #[cfg(all(unix, not(target_os = "macos")))]
        { octopus_util_pty::process_group::process_group_has_exited(self.process_group) }
        #[cfg(windows)]
        { self.job.active_processes().map(|count| count == 0) }
    }
}

impl Drop for OwnedCommand {
    fn drop(&mut self) {
        if !self.cleaned {
            let _ = self.kill_group();
            let _ = self.kill_root();
            let _ = self.observe_exit();
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
fn kill_command_group(process_group: u32) -> std::io::Result<()> {
    octopus_util_pty::process_group::kill_process_group(process_group)
}

struct CommandCapture<R> {
    reader: Option<R>,
    output: RetainedOutput,
    eof: bool,
    error: Option<String>,
}

#[cfg(unix)]
fn wait_for_capture(
    stdout: &CommandCapture<impl std::os::fd::AsRawFd>,
    stderr: &CommandCapture<impl std::os::fd::AsRawFd>,
) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let mut descriptors = [
        libc::pollfd {
            fd: stdout.reader.as_ref().map_or(-1, AsRawFd::as_raw_fd),
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: stderr.reader.as_ref().map_or(-1, AsRawFd::as_raw_fd),
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    if unsafe { libc::poll(descriptors.as_mut_ptr(), descriptors.len() as _, 10) } == -1 {
        let error = std::io::Error::last_os_error();
        if error.kind() != std::io::ErrorKind::Interrupted {
            return Err(error);
        }
    }
    Ok(())
}

#[cfg(unix)]
fn set_capture_nonblocking(reader: &impl std::os::fd::AsRawFd) -> std::io::Result<()> {
    let fd = reader.as_raw_fd();
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFL) };
    if flags == -1 || unsafe { libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } == -1 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}

trait CapturePipe: Read {
    fn prepare(&self) -> std::io::Result<()>;
    fn read_available(&mut self, buffer: &mut [u8]) -> std::io::Result<usize>;
}

#[cfg(unix)]
impl<R: Read + std::os::fd::AsRawFd> CapturePipe for R {
    fn prepare(&self) -> std::io::Result<()> {
        set_capture_nonblocking(self)
    }

    fn read_available(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        self.read(buffer)
    }
}

#[cfg(windows)]
impl<R: Read + std::os::windows::io::AsRawHandle> CapturePipe for R {
    fn prepare(&self) -> std::io::Result<()> {
        Ok(())
    }

    fn read_available(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        use std::io::{Error, ErrorKind};
        use std::ptr::null_mut;
        use windows_sys::Win32::Foundation::{ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED};
        use windows_sys::Win32::System::Pipes::PeekNamedPipe;
        let mut available = 0;
        let success = unsafe {
            PeekNamedPipe(self.as_raw_handle(), null_mut(), 0, null_mut(), &mut available, null_mut())
        };
        if success == 0 {
            let error = Error::last_os_error();
            return match error.raw_os_error().map(|code| code as u32) {
                Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED) => Ok(0),
                _ => Err(error),
            };
        }
        if available == 0 {
            return Err(ErrorKind::WouldBlock.into());
        }
        let length = (available as usize).min(buffer.len());
        self.read(&mut buffer[..length])
    }
}

#[cfg(windows)]
fn wait_for_capture<R, E>(_: &CommandCapture<R>, _: &CommandCapture<E>) -> std::io::Result<()> {
    std::thread::sleep(Duration::from_millis(5));
    Ok(())
}

impl<R: CapturePipe> CommandCapture<R> {
    fn new(reader: Option<R>, max_output_bytes: usize) -> Self {
        let error = match reader.as_ref() {
            Some(reader) => reader.prepare()
                .err()
                .map(|error| error.to_string()),
            None => Some("capture pipe is unavailable".to_string()),
        };
        Self {
            reader: if error.is_none() { reader } else { None },
            output: RetainedOutput::new(max_output_bytes),
            eof: false,
            error,
        }
    }

    fn drain_ready(&mut self) -> bool {
        let Some(reader) = self.reader.as_mut() else {
            return false;
        };
        let mut progressed = false;
        let mut buffer = [0u8; 64 * 1024];
        for _ in 0..4 {
            match reader.read_available(&mut buffer) {
                Ok(0) => {
                    self.eof = true;
                    self.reader.take();
                    break;
                }
                Ok(count) => {
                    self.output.push(&buffer[..count]);
                    progressed = true;
                }
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(error) => {
                    self.error = Some(error.to_string());
                    self.reader.take();
                    break;
                }
            }
        }
        progressed
    }

    fn finished(&self) -> bool {
        self.reader.is_none()
    }

    fn finish_capture(&mut self) {
        self.reader.take();
        if !self.eof && self.error.is_none() {
            self.error = Some("EOF was not observed before cleanup deadline".to_string());
        }
    }
}

struct RetainedOutput {
    max_bytes: usize,
    head: Vec<u8>,
    tail: VecDeque<Vec<u8>>,
    tail_bytes: usize,
    total_bytes: usize,
}

impl RetainedOutput {
    fn new(max_bytes: usize) -> Self {
        Self {
            max_bytes,
            head: Vec::with_capacity(max_bytes / 2),
            tail: VecDeque::new(),
            tail_bytes: 0,
            total_bytes: 0,
        }
    }

    fn push(&mut self, chunk: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(chunk.len());
        let head_budget = self.max_bytes / 2;
        let head_take = head_budget.saturating_sub(self.head.len()).min(chunk.len());
        self.head.extend_from_slice(&chunk[..head_take]);
        self.push_tail(&chunk[head_take..]);
    }

    fn push_tail(&mut self, chunk: &[u8]) {
        let tail_budget = self.max_bytes.saturating_sub(self.max_bytes / 2);
        if chunk.is_empty() || tail_budget == 0 {
            return;
        }
        if chunk.len() >= tail_budget {
            self.tail.clear();
            self.tail
                .push_back(chunk[chunk.len().saturating_sub(tail_budget)..].to_vec());
            self.tail_bytes = tail_budget;
            return;
        }
        self.tail.push_back(chunk.to_vec());
        self.tail_bytes = self.tail_bytes.saturating_add(chunk.len());
        while self.tail_bytes > tail_budget {
            let excess = self.tail_bytes - tail_budget;
            let front_len = self.tail.front().map(Vec::len).unwrap_or(0);
            if front_len <= excess {
                self.tail.pop_front();
                self.tail_bytes = self.tail_bytes.saturating_sub(front_len);
            } else {
                self.tail
                    .front_mut()
                    .expect("tail front exists")
                    .drain(..excess);
                self.tail_bytes -= excess;
            }
        }
    }

    fn finish(self) -> (Vec<u8>, usize) {
        let mut retained = Vec::with_capacity(self.head.len().saturating_add(self.tail_bytes));
        retained.extend_from_slice(&self.head);
        for chunk in self.tail {
            retained.extend_from_slice(&chunk);
        }
        (retained, self.total_bytes)
    }
}

#[cfg(unix)]
fn configure_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;

    command.process_group(0);
}

#[cfg(windows)]
fn configure_process_group(command: &mut Command) {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};

    command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
}

#[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
mod tests {
    use super::*;
    use crate::boundary::project_sandbox;
    use octopus_worker_env::{AbsPath, EnvContext, WorkerEnvCaps, WorkerEnvKindSpec};
    use std::collections::BTreeMap;

    fn git_worktree_spec() -> WorkerEnvKindSpec {
        serde_json::from_value(serde_json::json!({
            "worker_environment_kind_id": "wek_test_exec",
            "substrate_family": "process_exec",
            "door_driver_refs": ["system_coder_env"],
            "tool_process_bins": [
                "target/debug/octopus-coder-exec-tool",
                "target/debug/octopus-coder-fs-tool"
            ],
            "worker_consent": "explicit_ceiling",
            "supported_executor_kinds": ["exec"],
            "capabilities": ["filesystem", "process_exec", "git"],
            "boundary_defaults": {
                "read_root_refs": [{ "path": "repo_root", "access": ["read"] }],
                "write_root_refs": [{ "path": "worktree_root", "access": ["read", "write"] }],
                "protected_read_only_subpaths": [{ "path": "protected_branch_ref", "access": ["read"] }],
                "network_ceiling": "denied"
            },
            "lifecycle": { "requires_release": true }
        }))
        .expect("test wek spec parses")
    }

    fn ctx_for(repo: &std::path::Path, wt: &std::path::Path) -> EnvContext {
        EnvContext {
            additional_root_slots: Default::default(),
            root_slots: BTreeMap::from([
                ("repo_root".to_string(), AbsPath::new(repo).unwrap()),
                ("worktree_root".to_string(), AbsPath::new(wt).unwrap()),
                (
                    "protected_branch_ref".to_string(),
                    AbsPath::new(&wt.join(".git")).unwrap(),
                ),
            ]),
            env: BTreeMap::new(),
        }
    }

    #[test]
    fn empty_argv_is_fail_closed() {
        let tmp = std::env::temp_dir().join(format!("octo_floor_exec_{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        let ctx = ctx_for(&tmp, &tmp);
        let caps = WorkerEnvCaps::from_kind_boundary(&git_worktree_spec());
        let projected = project_sandbox(&git_worktree_spec(), &caps, &ctx).unwrap();
        let wt = AbsPath::new(&tmp).unwrap();
        let err = run_sandboxed_in_room(
            &projected,
            ProcessSandboxMode::Enforced,
            &wt,
            vec![],
            Duration::from_secs(1),
            1024,
            &AtomicBool::new(false),
        )
        .unwrap_err();
        assert!(matches!(err, WorkerEnvError::ExecFailed(_)));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn sandboxed_tmp_dir_prefers_writable_non_root_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let wt = tmp.path().join("wt");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&wt).unwrap();
        let ctx = ctx_for(&repo, &wt);
        let caps = WorkerEnvCaps::from_kind_boundary(&git_worktree_spec());
        let projected = project_sandbox(&git_worktree_spec(), &caps, &ctx).unwrap();
        let wt_abs = AbsPath::new(&wt).unwrap();
        let repo_abs = AbsPath::new(&repo).unwrap();

        assert_eq!(sandboxed_tmp_dir(&projected, &wt_abs).as_deref(), Some(wt_abs.as_path()));
        assert_eq!(sandboxed_tmp_dir(&projected, &repo_abs).as_deref(), Some(wt_abs.as_path()));

        let root_abs = AbsPath::new(Path::new("/")).unwrap();
        let root_sandbox = ProjectedSandbox::from_parts(
            vec![root_abs.clone()],
            Vec::new(),
            Vec::new(),
            octopus_worker_env::NetworkCeiling::Full,
        );
        let tmp = std::fs::canonicalize("/tmp").unwrap();
        assert_eq!(sandboxed_tmp_dir(&root_sandbox, &root_abs), Some(tmp.clone()));
        assert_eq!(sandboxed_tmp_dir(&root_sandbox, &repo_abs), Some(tmp));
        assert_eq!(sandboxed_room_process_argv(&root_sandbox, ProcessSandboxMode::Enforced, &root_abs,
            vec!["/usr/bin/true".into()]).unwrap(), vec!["/usr/bin/true".to_string()]);

        let read_only = ProjectedSandbox::from_parts(
            Vec::new(),
            Vec::new(),
            vec![root_abs.clone()],
            octopus_worker_env::NetworkCeiling::Full,
        );
        assert_eq!(sandboxed_tmp_dir(&read_only, &root_abs), None);
    }

    #[test]
    fn bounded_runner_truncates_output_and_terminates_the_process_group_on_deadline() {
        let mut command = Command::new("/bin/sh");
        command.args(["-lc", "printf 123456; sleep 2"]);
        let output = run_bounded_command(
            command,
            Duration::from_millis(500),
            4,
            "bounded runner probe",
            &AtomicBool::new(false),
        )
        .unwrap();
        assert_eq!(output.stdout, b"1256");
        assert_eq!(output.stdout_total_bytes, 6);
        assert!(output.stdout_truncated);
        assert!(output.timed_out);
        assert!(output.duration < Duration::from_secs(2));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bounded_runner_reaps_root_only_after_its_remaining_group_closes() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "trap '' HUP; /bin/sleep 30 & printf '%s %s\\n' \"$$\" \"$!\"; exit 7"]);
        let output = run_bounded_command(
            command, Duration::from_secs(5), 1024, "root exit cleanup", &AtomicBool::new(false),
        ).unwrap();
        assert_eq!(output.exit_code, 7);
        assert!(!output.timed_out);
        assert!(output.duration < Duration::from_secs(3));
        let ids: Vec<libc::pid_t> = std::str::from_utf8(&output.stdout).unwrap()
            .split_whitespace().map(|pid| pid.parse().unwrap()).collect();
        assert_eq!(ids.len(), 2);
        for pid in ids {
            assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
            assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn bounded_runner_cancel_closes_owned_group_and_preserves_neighbor() {
        let temp = tempfile::tempdir().unwrap();
        let ready = temp.path().join("ready");
        let cancelled = AtomicBool::new(false);
        let mut neighbor_command = Command::new("/bin/sleep");
        neighbor_command.arg("30");
        configure_process_group(&mut neighbor_command);
        let mut neighbor = neighbor_command.spawn().unwrap();
        let result = std::thread::scope(|scope| {
            scope.spawn(|| {
                let deadline = Instant::now() + Duration::from_secs(3);
                while !ready.exists() && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(10));
                }
                cancelled.store(true, Ordering::Release);
            });
            let mut command = Command::new("/bin/sh");
            command.args(["-c", "/bin/sleep 30 & printf '%s %s\\n' \"$$\" \"$!\"; : > \"$1\"; wait", "owned-cancel"])
                .arg(&ready);
            run_bounded_command(command, Duration::from_secs(5), 1024, "cancel cleanup", &cancelled)
        });
        let survived = neighbor.try_wait().unwrap().is_none();
        neighbor.kill().unwrap();
        neighbor.wait().unwrap();
        assert!(survived);
        let WorkerEnvError::ExecFailedWithOutput { captured, .. } = result.unwrap_err() else {
            panic!("cancellation must retain its execution evidence");
        };
        assert!(captured.cancelled && captured.exit_observed && ready.exists());
        assert!(captured.cleanup_errors.is_empty());
        assert!(captured.stdout_complete && captured.stderr_complete);
        let ids = std::str::from_utf8(&captured.output.stdout).unwrap().split_whitespace()
            .map(|pid| pid.parse::<libc::pid_t>().unwrap()).collect::<Vec<_>>();
        assert_eq!(ids.len(), 2);
        for pid in ids {
            assert_eq!(unsafe { libc::kill(pid, 0) }, -1);
            assert_eq!(std::io::Error::last_os_error().raw_os_error(), Some(libc::ESRCH));
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_temporary_aliases_do_not_grant_writes_outside_the_leased_root() {
        for (canonical, alias) in [("/private/tmp", "/tmp"), ("/private/var/tmp", "/var/tmp")] {
            let temporary = tempfile::Builder::new()
                .prefix("octopus-floor-")
                .tempdir_in(canonical)
                .unwrap();
            let root = temporary.path().canonicalize().unwrap();
            let worktree = root.join("worktree");
            std::fs::create_dir(&worktree).unwrap();
            let ctx = ctx_for(&worktree, &worktree);
            let caps = WorkerEnvCaps::from_kind_boundary(&git_worktree_spec());
            let projected = project_sandbox(&git_worktree_spec(), &caps, &ctx).unwrap();
            for (target, allowed) in [
                (worktree.join("granted"), true),
                (root.join("denied-canonical"), false),
                (
                    Path::new(alias)
                        .join(root.file_name().unwrap())
                        .join("denied-alias"),
                    false,
                ),
            ] {
                let result = run_sandboxed_in_room(
                    &projected,
                    ProcessSandboxMode::Enforced,
                    &AbsPath::new(&worktree).unwrap(),
                    vec!["/bin/mkdir".into(), target.to_string_lossy().into_owned()],
                    Duration::from_secs(5),
                    1024,
                    &AtomicBool::new(false),
                )
                .unwrap();
                assert!(!result.timed_out);
                assert_eq!(
                    result.exit_code == 0,
                    allowed,
                    "explicit roots, not temporary-directory aliases, decide write access: {}: {}",
                    target.display(),
                    String::from_utf8_lossy(&result.stderr)
                );
                assert_eq!(target.exists(), allowed);
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_floor_runs_cwd_relative_file_probe_in_worktree() {
        let root = std::env::temp_dir().join(format!(
            "octo_floor_macos_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let repo = root.join("repo");
        let wt = root.join("wt");
        std::fs::create_dir_all(wt.join("registry/generated")).unwrap();
        std::fs::create_dir_all(repo.join("registry")).unwrap();
        std::fs::write(wt.join("registry/generated/task.json"), b"{}\n").unwrap();

        let ctx = ctx_for(&repo, &wt);
        let caps = WorkerEnvCaps::from_kind_boundary(&git_worktree_spec());
        let projected = project_sandbox(&git_worktree_spec(), &caps, &ctx)
            .expect("worker-env sandbox projects");

        let out = run_sandboxed_in_room(
            &projected,
            ProcessSandboxMode::Enforced,
            &AbsPath::new(&wt).unwrap(),
            vec![
                "/bin/test".to_string(),
                "-f".to_string(),
                "registry/generated/task.json".to_string(),
            ],
            Duration::from_secs(5),
            64 * 1024,
            &AtomicBool::new(false),
        )
        .unwrap_or_else(|e| panic!("macOS worktree floor failed closed: {e}"));
        assert_eq!(
            out.exit_code,
            0,
            "cwd-relative file probe must succeed in the leased worktree; stderr={}",
            String::from_utf8_lossy(&out.stderr)
        );

        assert!(Command::new("git").args(["init", "--quiet"])
            .arg(&wt).status().unwrap().success());
        let git_context = ctx_for(std::path::Path::new("/"), &wt);
        let git_sandbox = project_sandbox(&git_worktree_spec(), &caps, &git_context).unwrap();
        let status = run_sandboxed_in_room(
            &git_sandbox, ProcessSandboxMode::Enforced, &AbsPath::new(&wt).unwrap(),
            vec!["git".into(), "status".into(), "--short".into(), "--branch".into()],
            Duration::from_secs(5), 4096, &AtomicBool::new(false),
        ).unwrap();
        assert_eq!(status.exit_code, 0, "{}", String::from_utf8_lossy(&status.stderr));
        assert!(!status.timed_out && !status.stdout.is_empty());

        let outside = root.join("outside");
        let target = outside.to_string_lossy().into_owned();
        for mode in [ProcessSandboxMode::Enforced, ProcessSandboxMode::Disabled] {
            let out = run_sandboxed_in_room(&projected, mode, &AbsPath::new(&wt).unwrap(),
                vec!["/bin/mkdir".into(), target.clone()], Duration::from_secs(5),
                1024, &AtomicBool::new(false)).unwrap();
            assert_eq!(out.exit_code == 0, mode == ProcessSandboxMode::Disabled);
        }
        assert!(sandboxed_room_process_argv(&projected, ProcessSandboxMode::Disabled,
            &AbsPath::new(&root).unwrap(), vec!["/usr/bin/true".into()]).is_err());
        let _ = std::fs::remove_dir_all(root);
    }
}

#[cfg(all(test, windows))]
#[test]
fn windows_room_job_captures_both_pipes_and_enforces_the_deadline() {
    fn command(script: &str) -> Command {
        let mut process = Command::new("powershell.exe");
        process.args(["-NoProfile", "-NonInteractive", "-Command", script]);
        process
    }

    let cancelled = AtomicBool::new(false);
    let output = run_bounded_command(
        command("[Console]::Out.Write('abcdef'); [Console]::Error.Write('err'); exit 17"),
        Duration::from_secs(30), 4, "capture", &cancelled,
    ).unwrap();
    assert_eq!(output.exit_code, 17,
        "PowerShell exited unexpectedly, timed_out={}, stdout={:?}, stderr={:?}",
        output.timed_out, String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
    assert_eq!(output.stdout, b"abef");
    assert_eq!(output.stdout_total_bytes, 6);
    assert!(output.stdout_truncated);
    assert_eq!(output.stderr, b"err");
    assert!(!output.timed_out);
    let expired = run_bounded_command(
        command("Start-Sleep -Seconds 60"), Duration::from_millis(300), 128, "timeout", &cancelled,
    ).unwrap();
    assert!(expired.timed_out, "PowerShell exited with {} before the deadline: {}",
        expired.exit_code, String::from_utf8_lossy(&expired.stderr));
}
