use super::*;

#[tokio::test]
async fn a_pipe_interrupt_does_not_terminate_the_process() -> anyhow::Result<()> {
    let cmd = std::path::PathBuf::from(std::env::var_os("SYSTEMROOT").unwrap())
        .join("System32")
        .join("cmd.exe");
    let (mut child, windows) = crate::win::JobObject::spawn_contained(
        Command::new(cmd)
            .args(["/d", "/q"])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )?;
    let mut terminator = PipeChildTerminator { windows };
    let error = terminator.signal(ProcessSignal::Interrupt).unwrap_err();
    assert_eq!(error.kind(), ErrorKind::Unsupported);
    assert!(child.try_wait()?.is_none());
    terminator.kill()?;
    let status = tokio::time::timeout(std::time::Duration::from_secs(5), child.wait()).await??;
    assert!(!status.success());
    Ok(())
}
