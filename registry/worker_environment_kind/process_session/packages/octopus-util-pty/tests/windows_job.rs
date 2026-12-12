#![cfg(windows)]

use octopus_util_pty::{TerminalSize, spawn_pipe_process, spawn_pty_process};
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::Duration;
use tokio::time::timeout;

fn shell() -> (String, PathBuf, HashMap<String, String>) {
    let root = PathBuf::from(std::env::var_os("SYSTEMROOT").unwrap());
    let cwd = root.join("System32");
    let program = cwd.join("cmd.exe").into_os_string().into_string().unwrap();
    let env = HashMap::from([
        (
            "SYSTEMROOT".to_string(),
            root.into_os_string().into_string().unwrap(),
        ),
        ("COMSPEC".to_string(), program.clone()),
        ("PATH".to_string(), cwd.to_str().unwrap().to_string()),
    ]);
    (program, cwd, env)
}

#[tokio::test]
async fn a_descendant_remains_owned_after_its_parent_exits() {
    let test = "a_descendant_remains_owned_after_its_parent_exits";
    let executable = std::env::current_exe().unwrap();
    const ROLE: &str = "OCTOPUS_JOB_TEST_ROLE";
    match std::env::var(ROLE).as_deref() {
        Ok("descendant") => {
            std::thread::sleep(Duration::from_secs(90));
            return;
        }
        Ok("parent") => {
            std::process::Command::new(&executable)
                .args(["--exact", test])
                .env(ROLE, "descendant")
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            return;
        }
        _ => {}
    }
    let (_, cwd, mut env) = shell();
    env.insert(ROLE.into(), "parent".into());
    let mut process = spawn_pipe_process(
        executable.to_str().unwrap(),
        &["--exact".into(), test.into()],
        &cwd,
        &env,
        &None,
    )
    .await
    .unwrap();
    let limit = Duration::from_secs(15);
    assert_eq!(
        timeout(limit, &mut process.exit_rx).await.unwrap().unwrap(),
        0
    );
    assert!(!process.session.termination_scope_has_exited().unwrap());
    process.session.request_terminate().unwrap();
    process.session.terminate_and_wait(limit).await.unwrap();
    assert!(process.session.termination_scope_has_exited().unwrap());
}

async fn expect_terminal_output(
    process: &mut octopus_util_pty::SpawnedProcess,
    expected: &str,
    limit: Duration,
) {
    let mut bytes = Vec::new();
    let result = timeout(limit, async {
        while let Some(chunk) = process.stdout_rx.recv().await {
            bytes.extend(chunk);
            if bytes
                .windows(expected.len())
                .any(|window| window == expected.as_bytes())
            {
                return true;
            }
            if bytes.len() > 65536 {
                break;
            }
        }
        false
    })
    .await;
    assert!(
        matches!(result, Ok(true)),
        "ConPTY did not return {expected:?}, captured {:?}, exit code {:?}",
        String::from_utf8_lossy(&bytes),
        process.session.exit_code()
    );
}

#[tokio::test]
async fn conpty_surfaces_terminal_output_and_the_exact_exit_code() {
    let (program, cwd, mut env) = shell();
    env.insert("OCTOPUS_TERMINAL_PROBE".into(), "octopus-console".into());
    let mut process = spawn_pty_process(
        &program,
        &[
            "/d".into(),
            "/q".into(),
            "/k".into(),
            "echo".into(),
            "octopus-ready".into(),
        ],
        &cwd,
        &env,
        &None,
        TerminalSize::default(),
    )
    .await
    .unwrap();
    let limit = Duration::from_secs(15);
    expect_terminal_output(&mut process, "octopus-ready", limit).await;
    process
        .session
        .resize(TerminalSize {
            rows: 33,
            cols: 101,
        })
        .unwrap();
    process
        .session
        .writer_sender()
        .send(b"echo %OCTOPUS_TERMINAL_PROBE%\r".to_vec())
        .await
        .unwrap();
    expect_terminal_output(&mut process, "octopus-console", limit).await;
    process
        .session
        .writer_sender()
        .send(b"exit 37\r".to_vec())
        .await
        .unwrap();
    assert_eq!(
        timeout(limit, &mut process.exit_rx).await.unwrap().unwrap(),
        37
    );
    process.session.terminate_and_wait(limit).await.unwrap();
    assert!(process.session.termination_scope_has_exited().unwrap());
}
