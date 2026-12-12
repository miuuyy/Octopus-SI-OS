#![cfg(windows)]

use octopus_descriptors::ProcessSandboxMode;
use octopus_verifiers::process_authority::ProcessAuthority;
use octopus_verifiers::windows_process::{LocalPipeMode, open_local_pipe, restricted_parent};
use std::fs;
use std::path::Path;

#[test]
fn windows_environment_preserves_host_evidence_regardless_of_case() {
    for name in [
        "Octopus_Interface_Descriptor_Json",
        "octopus_windows_process_authority",
        "Octopus_Private_Pipe_Transport",
        "octopus_private_publication_transport",
        "Octopus_Publication_Lock_File",
        "Octopus_Windows_Authority_Owner_Sid",
        "octopus_root_slots_json",
        "Octopus_Movements_Jsonl",
        "Octopus_Tool_Process_Durable_Var_Dir",
    ] {
        assert!(
            octopus_tool_registry::is_reserved_tool_process_env(name),
            "{name}"
        );
    }
    for name in ["SYSTEMROOT", "TEMP", "TMP", "ProgramFiles", "USERPROFILE"] {
        assert!(
            !octopus_tool_registry::is_reserved_tool_process_env(name),
            "{name}"
        );
    }
}

#[test]
fn windows_git_pointer_requires_authority_over_the_common_root() {
    use octopus_git_worktree_roots::{GIT_COMMON_ROOT_SLOT, REPO_ROOT_SLOT, with_git_common_root};
    use std::collections::BTreeMap;

    let fixture = tempfile::tempdir().unwrap();
    let checkout = fixture.path().join("checkout");
    let common = fixture.path().join("other repository").join(".git");
    fs::create_dir(&checkout).unwrap();
    fs::create_dir_all(&common).unwrap();
    fs::write(
        checkout.join(".git"),
        format!("gitdir: {}\n", common.display()),
    )
    .unwrap();
    let mut slots = BTreeMap::from([(REPO_ROOT_SLOT.to_string(), checkout)]);
    assert!(with_git_common_root(&slots).is_err());
    slots.insert(GIT_COMMON_ROOT_SLOT.into(), common.clone());
    assert_eq!(
        with_git_common_root(&slots).unwrap()[GIT_COMMON_ROOT_SLOT],
        common.canonicalize().unwrap()
    );
}

fn check_unproven_delegation(work: &Path, enabled: bool) {
    use octopus_verifiers::windows_process::{DelegateRequest, ProcessJob, delegate};
    use std::os::windows::process::CommandExt;
    use std::process::Stdio;

    eprintln!("AppContainer probe: preparing relay (delegation={enabled})");
    let probe = std::env::current_exe().unwrap();
    let mut prepared = ProcessAuthority::resolve(
        [],
        [],
        [],
        [],
        [],
        [],
        false,
        false,
        false,
        false,
        false,
        ProcessSandboxMode::Enforced,
    )
    .unwrap()
    .prepare(probe.to_str().unwrap(), &[], work, None, work)
    .unwrap();
    let request = DelegateRequest {
        tool: "probe".into(),
        movement_seq: 1,
        generation: "0".repeat(64),
    };
    let relay = delegate(request, &mut prepared).unwrap();
    eprintln!("AppContainer probe: creating relay job");
    let job = ProcessJob::new().unwrap();
    eprintln!("AppContainer probe: starting suspended relay");
    let mut child = prepared
        .command()
        .env_clear()
        .envs(&prepared.environment)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(0x0000000c) // DETACHED_PROCESS | CREATE_SUSPENDED
        .spawn()
        .unwrap();
    eprintln!("AppContainer probe: attaching suspended relay");
    let attachment = relay.attach(&child, &job, child.stdin.as_ref().unwrap());
    if !enabled {
        eprintln!("AppContainer probe: stopping refused relay");
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(
            attachment.is_err(),
            "the owner did not grant sandbox delegation"
        );
        return;
    }
    attachment.unwrap();
    eprintln!("AppContainer probe: resuming relay");
    job.assign_and_resume(&child).unwrap();
    let result = child.wait_with_output().unwrap();
    assert!(!result.status.success());
    let error = String::from_utf8_lossy(&result.stderr);
    assert!(error.contains("OCTOPUS_INTERFACE_ID"), "{error}");
}

#[test]
fn windows_process_enforces_exact_roots() {
    if restricted_parent().unwrap() {
        eprintln!("AppContainer probe: reading granted file");
        let writable = std::env::current_dir().unwrap();
        let outside = writable.parent().unwrap().join("excluded");
        assert_eq!(fs::read_to_string("granted.txt").unwrap(), "allowed");
        eprintln!("AppContainer probe: writing granted file");
        fs::write("result.txt", "ok").unwrap();
        eprintln!("AppContainer probe: checking denied read");
        assert!(fs::read(outside.join("private.txt")).is_err());
        eprintln!("AppContainer probe: checking denied write");
        assert!(fs::write(outside.join("ungranted.txt"), "bad").is_err());
        eprintln!("AppContainer probe: acquiring inherited broker endpoints");
        octopus_verifiers::windows_process::bind_private_acl_peers().unwrap();
        // A denied request exercises the broker round trip before a successful
        // request adds a new handle to this process.
        eprintln!("AppContainer probe: checking denied pipe");
        let denied = open_local_pipe(&outside.join("test.sock"), LocalPipeMode::Bind).unwrap_err();
        assert_eq!(denied.kind(), std::io::ErrorKind::PermissionDenied);
        eprintln!("AppContainer probe: binding local pipe");
        let endpoint = writable.join("test.sock");
        let listener = open_local_pipe(&endpoint, LocalPipeMode::Bind)
            .unwrap()
            .unwrap();
        eprintln!("AppContainer probe: connecting to local pipe");
        let client = open_local_pipe(&endpoint, LocalPipeMode::Connect)
            .unwrap()
            .unwrap();
        eprintln!("AppContainer probe: closing local pipe client");
        drop(client);
        eprintln!("AppContainer probe: closing local pipe listener");
        drop(listener);
        check_unproven_delegation(
            &writable,
            std::env::var("PROBE_DELEGATION").unwrap() == "yes",
        );
        eprintln!("AppContainer probe: relay check completed");
        return;
    }
    let executable = Path::new(env!("CARGO_BIN_EXE_octopus-windows-process-authority"));
    if std::env::var_os("OCTOPUS_WINDOWS_PROCESS_AUTHORITY").as_deref()
        != Some(executable.as_os_str())
    {
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "windows_process_enforces_exact_roots",
                "--nocapture",
            ])
            .env("OCTOPUS_WINDOWS_PROCESS_AUTHORITY", executable)
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    for enabled in [false, true] {
        run_exact_roots_probe(executable, enabled);
    }
}

fn run_exact_roots_probe(executable: &Path, enabled: bool) {
    let fixture = tempfile::tempdir().unwrap();
    // The runner's TEMP can contain an 8.3 alias. Use the same long path
    // for the child's cwd, its file grants and its logical pipe endpoints.
    let root =
        octopus_file_storage::windows::normalize(&fixture.path().canonicalize().unwrap()).unwrap();
    let work = root.join("work space Ω");
    let outside = root.join("excluded");
    fs::create_dir(&work).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(work.join("granted.txt"), "allowed").unwrap();
    fs::write(outside.join("private.txt"), "secret").unwrap();
    let binary = root.join("probe.exe");
    fs::copy(std::env::current_exe().unwrap(), &binary).unwrap();
    let authority = ProcessAuthority::resolve(
        [],
        [work.clone()],
        [],
        [],
        [],
        [executable.to_path_buf()],
        false,
        true,
        false,
        enabled,
        false,
        ProcessSandboxMode::Enforced,
    )
    .unwrap();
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
            &root,
        )
        .unwrap();
    let result = prepared
        .command()
        .current_dir(&work)
        .env_clear()
        .envs(&prepared.environment)
        .env("OCTOPUS_WINDOWS_PROCESS_AUTHORITY", executable)
        .env("PROBE_DELEGATION", if enabled { "yes" } else { "no" })
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "AppContainer probe (delegation={enabled}) returned {}: {} {}",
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
        ProcessAuthoritySpec, process_authority::ProcessAuthoritySpecExecution,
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
