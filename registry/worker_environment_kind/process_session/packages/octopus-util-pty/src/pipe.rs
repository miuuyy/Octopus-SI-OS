use std::collections::HashMap;
#[cfg(not(target_os = "macos"))]
use std::io;
use std::io::ErrorKind;
#[cfg(target_os = "macos")]
use std::os::unix::process::CommandExt;
use std::path::Path;
#[cfg(target_os = "macos")]
use std::process::Command;
use std::process::Stdio;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;

use anyhow::Result;
use tokio::io::AsyncRead;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::io::BufReader;
#[cfg(not(target_os = "macos"))]
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
#[cfg(not(target_os = "macos"))]
use tokio::task::JoinHandle;

#[cfg(not(target_os = "macos"))]
use crate::process::exit_code_from_status;
#[cfg(not(target_os = "macos"))]
use crate::process::ChildTerminator;
use crate::process::ProcessHandle;
#[cfg(not(target_os = "macos"))]
use crate::process::ProcessSignal;
use crate::process::SpawnedProcess;

#[cfg(target_os = "linux")]
use libc;

#[cfg(not(target_os = "macos"))]
struct PipeChildTerminator {
    #[cfg(windows)]
    windows: crate::win::JobObject,
    #[cfg(unix)]
    process_group_id: u32,
}

#[cfg(not(target_os = "macos"))]
impl ChildTerminator for PipeChildTerminator {
    fn signal(&mut self, signal: ProcessSignal) -> io::Result<()> {
        match signal {
            ProcessSignal::Interrupt => {
                #[cfg(unix)]
                {
                    crate::process_group::interrupt_process_group(self.process_group_id)
                }

                #[cfg(windows)]
                {
                    Err(crate::process::unsupported_signal(signal))
                }

                #[cfg(not(any(unix, windows)))]
                {
                    Err(crate::process::unsupported_signal(signal))
                }
            }
        }
    }

    fn kill(&mut self) -> io::Result<()> {
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            crate::process_group::kill_process_group(self.process_group_id)
        }

        #[cfg(target_os = "macos")]
        {
            crate::process_group::kill_process_group_with_member_fallback(self.process_group_id)
        }

        #[cfg(windows)]
        {
            self.windows.terminate()
        }

        #[cfg(not(any(unix, windows)))]
        {
            Ok(())
        }
    }

    fn termination_scope_has_exited(&self) -> io::Result<bool> {
        #[cfg(unix)]
        {
            crate::process_group::process_group_has_exited(self.process_group_id)
        }

        #[cfg(windows)]
        {
            self.windows.is_empty()
        }
        #[cfg(not(any(unix, windows)))]
        {
            Ok(true)
        }
    }
}

async fn read_output_stream<R>(mut reader: R, output_tx: mpsc::Sender<Vec<u8>>)
where
    R: AsyncRead + Unpin,
{
    let mut buf = vec![0u8; 8_192];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) => break,
            Ok(n) => {
                let _ = output_tx.send(buf[..n].to_vec()).await;
            }
            Err(ref e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
}

#[derive(Clone, Copy)]
enum PipeStdinMode {
    Piped,
    Null,
}

async fn spawn_process_with_stdin_mode(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    arg0: &Option<String>,
    stdin_mode: PipeStdinMode,
    inherited_fds: &[i32],
) -> Result<SpawnedProcess> {
    if program.is_empty() {
        anyhow::bail!("missing program for pipe spawn");
    }

    #[cfg(windows)]
    let program = {
        crate::win::validate_launch(program, arg0.as_deref(), inherited_fds)?;
        let mut paths = env.iter().filter(|(key, _)| key.eq_ignore_ascii_case("PATH"));
        let path = paths.next().map(|(_, value)| std::ffi::OsStr::new(value));
        anyhow::ensure!(paths.next().is_none(), "multiple Windows PATH variables");
        crate::win::resolve_windows_program(program.as_ref(), cwd, path)?
    };

    let mut command = Command::new(program);
    #[cfg(unix)]
    if let Some(arg0) = arg0 {
        command.arg0(arg0);
    }
    #[cfg(target_os = "linux")]
    let parent_pid = unsafe { libc::getpid() };
    #[cfg(unix)]
    let inherited_fds = inherited_fds.to_vec();
    #[cfg(unix)]
    unsafe {
        command.pre_exec(move || {
            crate::process_group::detach_from_tty()?;
            #[cfg(target_os = "linux")]
            crate::process_group::set_parent_death_signal(parent_pid)?;
            crate::pty::close_inherited_fds_except(&inherited_fds);
            Ok(())
        });
    }
    command.current_dir(cwd);
    command.env_clear();
    for (key, value) in env {
        command.env(key, value);
    }
    for arg in args {
        command.arg(arg);
    }
    match stdin_mode {
        PipeStdinMode::Piped => {
            command.stdin(Stdio::piped());
        }
        PipeStdinMode::Null => {
            command.stdin(Stdio::null());
        }
    }
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());

    #[cfg(windows)]
    let (mut child, windows_terminator) = crate::win::JobObject::spawn_contained(&mut command)?;
    #[cfg(not(windows))]
    let mut child = command.spawn()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    let process_group_id = child
        .id()
        .ok_or_else(|| io::Error::other("missing child pid"))?;

    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    #[cfg(target_os = "macos")]
    let group = Arc::new(crate::owned_process_group::OwnedProcessGroup::from_child(child));
    #[cfg(target_os = "macos")]
    let (stdin, stdout, stderr) = {
        // Keep process waiting entirely in OwnedProcessGroup; Tokio owns only
        // the pipes, so its orphan reaper cannot release our root PID.
        let streams = (|| -> std::io::Result<_> {
            Ok((
                stdin.map(tokio::process::ChildStdin::from_std).transpose()?,
                stdout.map(tokio::process::ChildStdout::from_std).transpose()?,
                stderr.map(tokio::process::ChildStderr::from_std).transpose()?,
            ))
        })();
        match streams {
            Ok(streams) => streams,
            Err(error) => {
                let cleanup = tokio::time::timeout(std::time::Duration::from_secs(3), async {
                    group.signal(libc::SIGKILL)?;
                    while !group.reap_if_finished()? {
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                    Ok::<(), std::io::Error>(())
                }).await;
                return Err(match cleanup {
                    Ok(Ok(())) => anyhow::anyhow!("pipe stream setup failed: {error}"),
                    Ok(Err(cleanup)) => anyhow::anyhow!(
                        "pipe stream setup failed: {error}; process cleanup failed: {cleanup}"
                    ),
                    Err(_) => anyhow::anyhow!(
                        "pipe stream setup failed: {error}; process cleanup timed out"
                    ),
                });
            }
        }
    };

    let (writer_tx, mut writer_rx) = mpsc::channel::<Vec<u8>>(128);
    let (stdout_tx, stdout_rx) = mpsc::channel::<Vec<u8>>(128);
    let (stderr_tx, stderr_rx) = mpsc::channel::<Vec<u8>>(128);
    let writer_handle = if let Some(stdin) = stdin {
        tokio::spawn(async move {
            let mut writer = stdin;
            while let Some(bytes) = writer_rx.recv().await {
                let _ = writer.write_all(&bytes).await;
                let _ = writer.flush().await;
            }
        })
    } else {
        drop(writer_rx);
        tokio::spawn(async {})
    };

    let stdout_handle = stdout.map(|stdout| {
        let stdout_tx = stdout_tx.clone();
        tokio::spawn(async move {
            read_output_stream(BufReader::new(stdout), stdout_tx).await;
        })
    });
    let stderr_handle = stderr.map(|stderr| {
        let stderr_tx = stderr_tx.clone();
        tokio::spawn(async move {
            read_output_stream(BufReader::new(stderr), stderr_tx).await;
        })
    });
    let mut reader_abort_handles = Vec::new();
    if let Some(handle) = stdout_handle.as_ref() {
        reader_abort_handles.push(handle.abort_handle());
    }
    if let Some(handle) = stderr_handle.as_ref() {
        reader_abort_handles.push(handle.abort_handle());
    }
    let reader_handle = tokio::spawn(async move {
        if let Some(handle) = stdout_handle {
            let _ = handle.await;
        }
        if let Some(handle) = stderr_handle {
            let _ = handle.await;
        }
    });

    let (exit_tx, exit_rx) = oneshot::channel::<i32>();
    let exit_status = Arc::new(AtomicBool::new(false));
    #[cfg(not(target_os = "macos"))]
    let wait_exit_status = Arc::clone(&exit_status);
    let exit_code = Arc::new(StdMutex::new(None));
    #[cfg(not(target_os = "macos"))]
    let wait_exit_code = Arc::clone(&exit_code);
    #[cfg(not(target_os = "macos"))]
    let wait_handle: JoinHandle<()> = tokio::spawn(async move {
        let code = match child.wait().await {
            Ok(status) => exit_code_from_status(status),
            Err(_) => -1,
        };
        wait_exit_status.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut guard) = wait_exit_code.lock() {
            *guard = Some(code);
        }
        let _ = exit_tx.send(code);
    });
    #[cfg(target_os = "macos")]
    let wait_handle = crate::owned_process_group::spawn_waiter(
        Arc::clone(&group), Arc::clone(&exit_status), Arc::clone(&exit_code), exit_tx, false,
    );

    let handle = ProcessHandle::new(
        writer_tx,
        #[cfg(target_os = "macos")]
        Box::new(group),
        #[cfg(not(target_os = "macos"))]
        Box::new(PipeChildTerminator {
            #[cfg(windows)]
            windows: windows_terminator,
            #[cfg(unix)]
            process_group_id,
        }),
        reader_handle,
        reader_abort_handles,
        writer_handle,
        wait_handle,
        exit_status,
        exit_code,
        None,
        None,
    );

    Ok(SpawnedProcess {
        session: handle,
        stdout_rx,
        stderr_rx,
        exit_rx,
    })
}

pub async fn spawn_process(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    arg0: &Option<String>,
) -> Result<SpawnedProcess> {
    spawn_process_with_inherited_fds(program, args, cwd, env, arg0, &[]).await
}

pub async fn spawn_process_with_inherited_fds(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    arg0: &Option<String>,
    inherited_fds: &[i32],
) -> Result<SpawnedProcess> {
    spawn_process_with_stdin_mode(
        program,
        args,
        cwd,
        env,
        arg0,
        PipeStdinMode::Piped,
        inherited_fds,
    )
    .await
}

pub async fn spawn_process_no_stdin(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    arg0: &Option<String>,
) -> Result<SpawnedProcess> {
    spawn_process_no_stdin_with_inherited_fds(program, args, cwd, env, arg0, &[]).await
}

pub async fn spawn_process_no_stdin_with_inherited_fds(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    arg0: &Option<String>,
    inherited_fds: &[i32],
) -> Result<SpawnedProcess> {
    spawn_process_with_stdin_mode(
        program,
        args,
        cwd,
        env,
        arg0,
        PipeStdinMode::Null,
        inherited_fds,
    )
    .await
}

#[cfg(all(test, windows))]
#[path = "pipe_tests.rs"]
mod tests;
