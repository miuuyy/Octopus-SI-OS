#![cfg(windows)]

use octopus_descriptors::ProcessSandboxMode;
use octopus_verifiers::process_authority::ProcessAuthority;
use octopus_verifiers::windows_process::{open_local_pipe, restricted_parent, LocalPipeMode};
use std::fs;
use std::path::Path;

#[test]
fn windows_process_enforces_exact_roots() {
    if restricted_parent().unwrap() {
        let writable = std::env::current_dir().unwrap();
        let outside = writable.parent().unwrap().join("excluded");
        assert_eq!(fs::read_to_string("granted.txt").unwrap(), "allowed");
        fs::write("result.txt", "ok").unwrap();
        assert!(fs::read(outside.join("private.txt")).is_err());
        assert!(fs::write(outside.join("ungranted.txt"), "bad").is_err());
        let endpoint = writable.join("test.sock");
        let listener = open_local_pipe(&endpoint, LocalPipeMode::Bind)
            .unwrap()
            .unwrap();
        assert!(open_local_pipe(&endpoint, LocalPipeMode::Connect)
            .unwrap()
            .is_some());
        assert!(open_local_pipe(&outside.join("test.sock"), LocalPipeMode::Bind).is_err());
        drop(listener);
        return;
    }
    let fixture = tempfile::tempdir().unwrap();
    let work = fixture.path().join("work space Ω");
    let outside = fixture.path().join("excluded");
    fs::create_dir(&work).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(work.join("granted.txt"), "allowed").unwrap();
    fs::write(outside.join("private.txt"), "secret").unwrap();
    let binary = fixture.path().join("probe.exe");
    fs::copy(std::env::current_exe().unwrap(), &binary).unwrap();
    let authority = ProcessAuthority::resolve(
        [],
        [work.clone()],
        [],
        [],
        [],
        [],
        false,
        true,
        false,
        false,
        false,
        ProcessSandboxMode::Enforced,
    )
    .unwrap();
    let executable = Path::new(env!("CARGO_BIN_EXE_octopus-windows-process-authority"));
    std::env::set_var("OCTOPUS_WINDOWS_PROCESS_AUTHORITY", executable);
    let prepared = authority
        .prepare(
            binary.to_str().unwrap(),
            &[
                "--exact".into(),
                "windows_process_enforces_exact_roots".into(),
                "--nocapture".into(),
            ],
            &work,
            None,
            fixture.path(),
        )
        .unwrap();
    let result = prepared
        .command()
        .current_dir(&work)
        .env_clear()
        .envs(&prepared.environment)
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "AppContainer probe returned {}: {} {}",
        result.status,
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
    assert_eq!(fs::read_to_string(work.join("result.txt")).unwrap(), "ok");
    assert!(!outside.join("ungranted.txt").exists());
}

#[test]
fn windows_optional_write_is_formed_only_when_the_named_file_exists() {
    use octopus_verifiers::{
        process_authority::ProcessAuthoritySpecExecution, ProcessAuthoritySpec,
    };
    use std::collections::BTreeMap;
    let fixture = tempfile::tempdir().unwrap();
    let file = fixture.path().join("pending.lock");
    let environment =
        BTreeMap::from([("OPTIONAL_WRITE".to_string(), file.clone().into_os_string())]);
    let spec = ProcessAuthoritySpec {
        optional_write_env_paths: ["OPTIONAL_WRITE".to_string()].into_iter().collect(),
        ..Default::default()
    };
    let form = || {
        spec.resolve(
            fixture.path(),
            &BTreeMap::new(),
            &environment,
            [],
            [],
            [],
            [],
        )
        .unwrap()
        .authority
    };
    assert!(form().writable().is_empty());
    fs::write(&file, b"").unwrap();
    let granted = form();
    assert_eq!(granted.writable().len(), 1);
    assert!(granted.writable().contains(&file.canonicalize().unwrap()));
    fs::remove_file(file).unwrap();
    assert!(form().writable().is_empty());
}
