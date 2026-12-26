use anyhow::Context as _;
use filedescriptor::OwnedHandle;
use portable_pty::Child;
use portable_pty::ChildKiller;
use portable_pty::ExitStatus;
use std::io::Error as IoError;
use std::io::Result as IoResult;
use std::os::windows::io::AsRawHandle;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::Mutex;
use std::task::Context;
use std::task::Poll;
use winapi::shared::minwindef::DWORD;
use winapi::um::processthreadsapi::*;
use winapi::um::synchapi::WaitForSingleObject;
use winapi::um::winbase::INFINITE;
use winapi::um::winbase::{WAIT_FAILED, WAIT_OBJECT_0};

pub(crate) mod conpty;
mod job;
mod procthreadattr;
mod psuedocon;

pub use conpty::ConPtySystem;
pub use job::JobObject;
pub use psuedocon::PsuedoCon;
pub use psuedocon::conpty_supported;

pub fn resolve_windows_program(
    program: &std::ffi::OsStr,
    cwd: &std::path::Path,
    search_path: Option<&std::ffi::OsStr>,
) -> anyhow::Result<std::path::PathBuf> {
    use std::path::{Component, Path, PathBuf};

    anyhow::ensure!(!program.is_empty(), "empty Windows program name");
    anyhow::ensure!(
        cwd.is_absolute() && cwd.is_dir(),
        "invalid working directory '{}'",
        cwd.display()
    );
    let mut exe = PathBuf::from(program);
    if !exe
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("exe") || ext.eq_ignore_ascii_case("com"))
    {
        exe.as_mut_os_string().push(".exe");
    }
    let absolute = |path: &Path| -> anyhow::Result<PathBuf> {
        if path.is_absolute() {
            return Ok(path.to_path_buf());
        }
        anyhow::ensure!(
            !path.has_root() && !matches!(path.components().next(), Some(Component::Prefix(_))),
            "drive-relative Windows path is unsupported: {}",
            path.display()
        );
        Ok(cwd.join(path))
    };
    if exe.components().count() > 1 {
        let path = absolute(&exe)?;
        anyhow::ensure!(
            path.is_file(),
            "Windows program '{}' is unavailable",
            path.display()
        );
        return Ok(path);
    }
    let path = search_path
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow::anyhow!("Windows program '{}' requires PATH", exe.display()))?;
    for dir in std::env::split_paths(path) {
        let candidate = absolute(&dir)?.join(&exe);
        if candidate.is_file() {
            return Ok(candidate);
        }
    }
    anyhow::bail!("Windows program '{}' was not found in PATH", exe.display())
}

pub(crate) fn validate_launch(
    program: &str,
    arg0: Option<&str>,
    inherited_fds: &[i32],
) -> anyhow::Result<()> {
    anyhow::ensure!(
        inherited_fds.is_empty(),
        "Windows does not support Unix file descriptor inheritance"
    );
    anyhow::ensure!(
        arg0.is_none_or(|name| name == program),
        "Windows does not support overriding argv[0]"
    );
    Ok(())
}

#[derive(Debug)]
pub struct WinChild {
    proc: Mutex<OwnedHandle>,
    job: Arc<JobObject>,
}

impl WinChild {
    pub(crate) fn new(proc: OwnedHandle, job: Arc<JobObject>) -> Self {
        Self {
            proc: Mutex::new(proc),
            job,
        }
    }

    pub(crate) fn job(&self) -> Arc<JobObject> {
        Arc::clone(&self.job)
    }

    fn exit_status(&self, timeout: DWORD) -> IoResult<Option<ExitStatus>> {
        let proc = self
            .proc
            .lock()
            .map_err(|_| IoError::other("child process lock poisoned"))?;
        let handle = proc.as_raw_handle().cast();
        match unsafe { WaitForSingleObject(handle, timeout) } {
            WAIT_OBJECT_0 => {
                let mut status = 0;
                if unsafe { GetExitCodeProcess(handle, &mut status) } == 0 {
                    return Err(IoError::last_os_error());
                }
                Ok(Some(ExitStatus::with_exit_code(status)))
            }
            WAIT_FAILED => Err(IoError::last_os_error()),
            _ => Ok(None),
        }
    }
}

impl ChildKiller for WinChild {
    fn kill(&mut self) -> IoResult<()> {
        self.job.terminate()
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(WinChildKiller {
            job: Arc::clone(&self.job),
        })
    }
}

#[derive(Debug)]
pub struct WinChildKiller {
    job: Arc<JobObject>,
}

impl ChildKiller for WinChildKiller {
    fn kill(&mut self) -> IoResult<()> {
        self.job.terminate()
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(WinChildKiller {
            job: Arc::clone(&self.job),
        })
    }
}

impl Child for WinChild {
    fn try_wait(&mut self) -> IoResult<Option<ExitStatus>> {
        self.exit_status(0)
    }

    fn wait(&mut self) -> IoResult<ExitStatus> {
        self.exit_status(INFINITE)?
            .ok_or_else(|| IoError::other("unexpected Windows process wait result"))
    }

    fn process_id(&self) -> Option<u32> {
        let proc = self.proc.lock().ok()?;
        let res = unsafe { GetProcessId(proc.as_raw_handle() as _) };
        if res == 0 { None } else { Some(res) }
    }

    fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
        let proc = self.proc.lock().ok()?;
        Some(proc.as_raw_handle())
    }
}

impl std::future::Future for WinChild {
    type Output = anyhow::Result<ExitStatus>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context) -> Poll<anyhow::Result<ExitStatus>> {
        match self.exit_status(0) {
            Ok(Some(status)) => Poll::Ready(Ok(status)),
            Err(err) => Poll::Ready(Err(err).context("Failed to retrieve process exit status")),
            Ok(None) => {
                let proc = self
                    .proc
                    .lock()
                    .map_err(|_| anyhow::anyhow!("child process lock poisoned"))?
                    .try_clone()?;
                let waker = cx.waker().clone();
                std::thread::spawn(move || {
                    unsafe {
                        WaitForSingleObject(proc.as_raw_handle() as _, INFINITE);
                    }
                    waker.wake();
                });
                Poll::Pending
            }
        }
    }
}
