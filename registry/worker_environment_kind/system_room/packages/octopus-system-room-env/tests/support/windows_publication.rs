use super::*;
use octopus_descriptors::{ArtifactId, ProcessSandboxMode};
use octopus_file_storage::windows;
use octopus_file_write_contract::{effect_root, windows_publications};
use octopus_interfaces::{GrantProjection, InterfaceArtifactFile, InvocationMetadata};
use octopus_verifiers::{process_authority::ProcessAuthority, windows_process::restricted_parent};
use serde_json::{Value, json};
use std::fs;

const LIMIT: u64 = 1024 * 1024;
const BEFORE: &[u8] = b"{\"phase\":\"ready\"}";
const AFTER: &[u8] = b"{\"phase\":\"done\"}\n";
const SIBLING: &[u8] = b"not granted";

fn payload(path: &Path) -> Value {
    json!({
        "path":path,
        "expected_before_hash":ContentHash::of_bytes(BEFORE).to_hex(),
        "patch":[{"op":"replace","path":"/phase","value":"done"}],
        "json_format":"compact",
        "expected_after_hash":ContentHash::of_bytes(AFTER).to_hex(),
    })
}

fn invocation(arguments: &Value) -> (ArtifactRef, Vec<u8>) {
    let bytes = serde_json::to_vec(&json!({"tool":"file.write","arguments":arguments})).unwrap();
    let content = ContentHash::of_bytes(&bytes);
    let id = ArtifactId::new(format!("tool.call:{}", content.to_hex()));
    (ArtifactRef { id, content }, bytes)
}

fn restricted_call() {
    let cwd = std::env::current_dir()
        .expect("AppContainer must expose the durable directory as its current directory");
    let durable = windows::normalize(&cwd).unwrap_or_else(|error| {
        panic!(
            "invalid AppContainer working directory '{}': {error}",
            cwd.display()
        )
    });
    let runs = durable.parent().unwrap().join("runs");
    let target = runs.join("текущий.json");
    let sibling = runs.join("other.json");
    let arguments = payload(&target);
    let (artifact, bytes) = invocation(&arguments);
    let kinds = vec!["system_room".to_string()];
    let roots = BTreeMap::from([("run_records_root".to_string(), runs)]);
    let input = InterfaceInvocationEnvelope {
        artifact,
        artifact_file: InterfaceArtifactFile::write(durable.join("calls"), "tool.call", &bytes)
            .expect(
                "AppContainer could not publish the tool.call artifact under its durable directory",
            ),
        artifact_binding_payloads: vec![],
        metadata: Some(InvocationMetadata::new(GrantProjection {
            worker_environment_kinds: kinds.clone(),
            ..Default::default()
        })),
    };
    let effects = effect_root(&durable);
    let apply = |args: &Value| execute_file_write(&input, args, &kinds, &roots, &effects, LIMIT);
    assert!(
        windows::has_publication_broker(),
        "AppContainer has no inherited publication channel"
    );
    assert!(
        windows::is_delegated_publication_target(&target).unwrap_or_else(|error| panic!(
            "broker rejected the admitted target '{}': {error}",
            target.display()
        ))
    );
    assert!(fs::OpenOptions::new().write(true).open(&target).is_err());
    assert!(fs::OpenOptions::new().write(true).open(&sibling).is_err());
    assert!(fs::read(&sibling).is_err());
    assert!(windows::delegated_preimage(&sibling, LIMIT).is_err());
    assert!(apply(&payload(&sibling)).is_err());
    let operation = publication_operation_id(&input, false, 0).unwrap();
    let before = ContentHash::of_bytes(SIBLING).to_hex();
    assert!(
        WriteGuard::acquire_operation(&sibling, false, &operation)
            .and_then(|guard| guard.publish(
                &operation,
                Some(&before),
                b"changed",
                DigestAlgorithm::Blake3
            ))
            .is_err()
    );
    let mut stale = arguments.clone();
    stale["expected_before_hash"] = json!(ContentHash::of_bytes(b"stale").to_hex());
    let refusal = apply(&stale).expect_err("file.write accepted a stale preimage");
    assert!(
        refusal.contains("optimistic hash mismatch"),
        "expected an optimistic preimage rejection for '{}', got {refusal}",
        target.display()
    );
    let result = apply(&arguments).expect("file.write failed for the approved run record");
    assert_eq!(result["writes"][0]["path"], arguments["path"]);
    assert_eq!(
        result["writes"][0]["before_hash"],
        ContentHash::of_bytes(BEFORE).to_hex()
    );
    assert_eq!(
        result["writes"][0]["after_hash"],
        ContentHash::of_bytes(AFTER).to_hex()
    );
    assert_eq!(
        apply(&arguments).expect("replaying the same file.write failed"),
        result
    );
}

#[test]
fn windows_room_exact_run_update_checks_preimage_and_preserves_replay() {
    const ENTERED: &str = "Windows publication test entered";
    const COMPLETED: &str = "AppContainer checked file.write and replay";
    eprintln!("{ENTERED} (pid {})", std::process::id());
    if restricted_parent().expect("cannot inspect the publication test token") {
        eprintln!("Publication test is running under AppContainer");
        restricted_call();
        eprintln!("{COMPLETED}");
        return;
    }
    let launcher = PathBuf::from(
        std::env::var_os("OCTOPUS_WINDOWS_PROCESS_AUTHORITY")
            .expect("set OCTOPUS_WINDOWS_PROCESS_AUTHORITY to the compiled Windows launcher"),
    );
    let temp = tempfile::tempdir().unwrap();
    let root = windows::normalize(&temp.path().canonicalize().unwrap()).unwrap();
    windows::prepare_publication_lock(&root).unwrap();
    let durable = root.join("effects");
    let runs = root.join("runs");
    fs::create_dir(&durable).unwrap();
    fs::create_dir(&runs).unwrap();
    let target = runs.join("текущий.json");
    let sibling = runs.join("other.json");
    fs::write(&target, BEFORE).unwrap();
    fs::write(&sibling, SIBLING).unwrap();
    let probe = root.join("probe.exe");
    fs::copy(std::env::current_exe().unwrap(), &probe).unwrap();
    let arguments = payload(&target);
    let (artifact, _) = invocation(&arguments);
    let run = |phase: &str| {
        let authority = ProcessAuthority::resolve(
            [],
            [durable.clone()],
            [],
            [],
            [target.clone()],
            [],
            false,
            false,
            false,
            false,
            false,
            ProcessSandboxMode::Enforced,
        )
        .unwrap();
        let name = "file_write::windows_publication::windows_room_exact_run_update_checks_preimage_and_preserves_replay";
        let mut prepared = authority
            .prepare(
                probe.to_str().unwrap(),
                &["--exact".into(), name.into(), "--nocapture".into()],
                &durable,
                None,
                &root,
            )
            .unwrap();
        assert_eq!(prepared.program, launcher);
        let publications =
            windows_publications(None, &arguments, &artifact, &durable, LIMIT).unwrap();
        prepared.authorize_publications(publications).unwrap();
        let result = prepared
            .command()
            .current_dir(&durable)
            .env_clear()
            .envs(&prepared.environment)
            .output()
            .unwrap_or_else(|error| {
                panic!(
                    "{phase}: cannot start launcher '{}': {error}",
                    launcher.display()
                )
            });
        let stderr = String::from_utf8_lossy(&result.stderr);
        let stdout = String::from_utf8_lossy(&result.stdout);
        let stage = match result.status.code() {
            Some(windows_sys::Win32::Foundation::STATUS_DLL_INIT_FAILED)
                if !stderr.contains(ENTERED) =>
            {
                "DLL initialization failed before entering the publication test"
            }
            _ if !stderr.contains(ENTERED) => "the child did not enter the publication test",
            _ if !stderr.contains(COMPLETED) => "the child did not finish the publication checks",
            _ => "the child exited after the publication checks",
        };
        assert!(
            result.status.success() && stderr.contains(COMPLETED),
            "{phase}: {stage}, launcher '{}' returned {} for '{}' in '{}'\nstdout: {stdout}\nstderr: {stderr}",
            launcher.display(),
            result.status,
            target.display(),
            durable.display(),
        );
        assert_eq!(fs::read(&sibling).unwrap(), SIBLING);
    };
    run("initial exact publication");
    assert_eq!(fs::read(&target).unwrap(), AFTER);
    fs::write(&target, b"later version").unwrap();
    run("publication replay after an independent edit");
    assert_eq!(fs::read(&target).unwrap(), b"later version");
}

#[test]
fn windows_room_publication_order_and_deletion_are_bound_to_the_artifact() {
    let durable = Path::new("C:/Home/state/worker");
    let target = Path::new("C:/Home/runs/first.json");
    let second = Path::new("C:/Home/runs/second.json");
    let directory = Path::new("C:/Home/runs/empty");
    let entries = [target, second].map(|path| json!({
        "path":path, "content":"contents", "expected_before_content":null, "expected_before_hash":null,
    }));
    let ordered = json!({"ordered":true,"writes":entries});
    let (artifact, _) = invocation(&ordered);
    let calls = windows_publications(None, &ordered, &artifact, durable, LIMIT).unwrap();
    let identity = PublicationIdentity::from_artifact(&artifact).unwrap();
    assert_eq!(calls.len(), 2);
    for (index, path) in [target, second].into_iter().enumerate() {
        let call = &calls[index];
        assert_eq!(call.path, path);
        assert_eq!(call.operation_id, identity.write(true, index));
        assert_eq!(call.max_bytes, LIMIT);
        assert!(call.require_absent);
        assert_eq!(
            call.expected_after,
            Some(ContentHash::of_bytes(b"contents").to_hex())
        );
        assert!(call.expected_before.is_none());
        assert!(!call.remove);
        assert!(call.directory_destination.is_none());
    }
    let deletion = json!({
        "deletes":[{"path":target,"expected_before_hash":ContentHash::of_bytes(BEFORE).to_hex()}],
        "empty_directories":[directory],
    });
    let (artifact, _) = invocation(&deletion);
    let calls = windows_publications(Some("delete"), &deletion, &artifact, durable, LIMIT).unwrap();
    let identity = PublicationIdentity::from_artifact(&artifact).unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].operation_id, identity.delete(0));
    assert_eq!(calls[0].path, target);
    assert!(calls[0].remove && calls[0].directory_destination.is_none());
    assert_eq!(
        calls[0].expected_before,
        Some(ContentHash::of_bytes(BEFORE).to_hex())
    );
    assert!(!calls[0].require_absent);
    assert_eq!(calls[1].operation_id, identity.remove_directory(0));
    assert_eq!(calls[1].path, directory);
    assert!(calls[1].remove);
    assert_eq!(
        calls[1].directory_destination,
        Some(identity.directory_destination(&effect_root(durable), 0))
    );
    let repeated = json!({"writes":[payload(target),payload(target)]});
    assert!(windows_publications(None, &repeated, &artifact, durable, LIMIT).is_err());
    let metadata = payload(&effect_root(durable).join("blobs").join("record"));
    assert!(windows_publications(None, &metadata, &artifact, durable, LIMIT).is_err());
}

#[test]
fn windows_room_receipts_match_the_exact_drive_path_and_preserve_its_spelling() {
    let declared = Path::new(r"\\?\D:\Octopus\runs\текущий.json");
    let resolved = Path::new("D:/Octopus/runs/текущий.json");
    let receipt = PublicationReceipt {
        digest_algorithm: DigestAlgorithm::Blake3,
        operation_id: "exact".into(),
        path: PathBuf::from(r"D:\Octopus\runs\текущий.json"),
        before_hash: None,
        after_hash: Some(ContentHash::of_bytes(AFTER).to_hex()),
        bytes: AFTER.len() as u64,
        outcome: PublicationOutcome::Applied,
        error: None,
    };
    let verify = |path: &Path| {
        check_publication(
            &receipt,
            "exact",
            path,
            None,
            &ContentHash::of_bytes(AFTER).to_hex(),
            AFTER.len() as u64,
        )
    };
    verify(declared).unwrap();
    verify(resolved).unwrap();
    assert_eq!(
        evidence_path(declared, resolved).unwrap().as_os_str(),
        declared.as_os_str()
    );
    assert!(verify(Path::new("D:/Octopus/runs/other.json")).is_err());
    assert!(verify(Path::new("C:/Octopus/runs/текущий.json")).is_err());
    assert!(verify(Path::new("D:/Octopus/runs/текущий.json:stream")).is_err());
}
