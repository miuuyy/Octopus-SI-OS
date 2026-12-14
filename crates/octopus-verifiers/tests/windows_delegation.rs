#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() {
    probe::run()
}

#[cfg(windows)]
mod probe {
    use octopus_descriptors::{ProcessAuthoritySpec, ProcessRootSubpathSpec};
    use octopus_file_storage::windows as storage;
    use octopus_verifiers::process_authority::{PreparedProcess, ProcessAuthoritySpecExecution};
    use octopus_verifiers::windows_process::{
        self, DelegateRequest, DelegatedLaunch, LocalPipeMode, ProcessJob, open_local_pipe,
    };
    use std::env;
    use std::fs;
    use std::io::{Read, Write};
    use std::path::Path;

    const LAUNCHER: &str = "octopus-windows-process-authority.exe";
    const DECODE: &str = "decoded-input";

    fn door_state(cwd: &Path) -> std::path::PathBuf {
        cwd.parent().unwrap().join("door-state")
    }

    fn record(cwd: &Path) -> std::path::PathBuf {
        cwd.parent().unwrap().join("records").join("Запись.json")
    }

    fn read_slot(cwd: &Path, expected: &[u8]) {
        let file = record(cwd);
        let exact = octopus_verifiers::process_authority::resolve_process_exact_path(&file).unwrap();
        assert_eq!(fs::read(&exact).unwrap(), expected);
        assert!(fs::write(&exact, b"overwrite").is_err());
        assert!(fs::read(file.with_file_name("unrelated.json")).is_err());
        assert!(fs::read_dir(file.parent().unwrap()).is_err());
    }

    fn prepare(cwd: &Path, bin: &str, argument: &str, door: bool) -> PreparedProcess {
        let allowed = if door {
            vec![cwd.join("tool.exe")]
        } else {
            vec![]
        };
        let write = if door {
            vec![door_state(cwd)]
        } else {
            vec![cwd.join("output")]
        };
        let mut authority = ProcessAuthoritySpec {
            allow_sandbox_delegation: door,
            allow_local_ipc: !door,
            ..Default::default()
        };
        let owner = cwd.parent().unwrap().join("owner");
        if door {
            authority.optional_read_root_slots.insert("host_root".into());
            authority.read_root_slots.insert("owner_root".into());
            authority.read_root_slots.insert("record".into());
        } else {
            authority.read_root_slots.insert("registry_artifact_root".into());
        }
        let slots = [
            ("host_root".into(), cwd.parent().unwrap().join("host")),
            ("owner_root".into(), owner.clone()),
            ("record".into(), record(cwd)),
            ("registry_artifact_root".into(), cwd.parent().unwrap().join("artifact")),
        ].into();
        let mut resolved = authority.resolve(cwd, &slots, &Default::default(), [cwd.to_owned()], write, allowed, [])
            .unwrap().authority;
        if door {
            resolved = resolved.with_private_environment_roots(&door_state(cwd), Some(&owner)).unwrap();
        }
        resolved.prepare(
            cwd.join(bin).to_str().unwrap(),
            &[argument.into()],
            cwd,
            None,
            cwd,
        )
        .unwrap()
    }

    fn verify(request: &DelegateRequest) -> Result<DelegatedLaunch, String> {
        assert!(env::var_os(storage::LOCAL_VOLUMES).is_none());
        if request.tool != "probe"
            || request.movement_seq != 42
            || (request.generation != "a".repeat(64) && request.generation != "b".repeat(64))
        {
            return Err("incorrect tool identity".into());
        }
        let cwd = env::current_dir().unwrap();
        let file = record(&cwd);
        storage::prepare_publication_lock(cwd.parent().unwrap()).unwrap();
        use octopus_file_storage::publication::{publish, PublicationOutcome};
        use sha2::{Digest, Sha256};
        let mut before = hex::encode(Sha256::digest(b"first"));
        for (id, bytes) in [("second", b"second".as_slice()), ("third", b"third".as_slice())] {
            let operation = format!("{id}-{}", std::process::id());
            let receipt = publish(&file, &operation, Some(&before), bytes).unwrap();
            assert_eq!(receipt.outcome, PublicationOutcome::Applied);
            before = receipt.after_hash.unwrap();
        }
        let directory = storage::open_directory(&door_state(&cwd)).unwrap();
        assert!(storage::verify_private_directory_handle(&directory).is_err());
        windows_process::verify_running_directory(&door_state(&cwd)).unwrap();
        let host = cwd.parent().unwrap().join("host");
        let owner = cwd.parent().unwrap().join("owner");
        assert!(windows_process::verify_running_directory(&host).is_err());
        assert!(storage::verify_private_directory(&owner).is_err());
        windows_process::verify_running_directory(&owner).unwrap();
        let read = |path: &Path| windows_process::with_running_file(path, "private".as_ref(), |file| {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            Ok(bytes)
        });
        assert_eq!(read(&owner).unwrap(), b"shared input");
        assert!(read(&host).is_err());
        assert!(read(&owner.join("nested")).is_err());
        let mut input = storage::open_child(&directory, DECODE.as_ref(), false).unwrap();
        let mut bytes = Vec::new();
        input.read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"decoded call");
        assert_eq!(request.owner_decode_hash, Some(octopus_ledger::ContentHash::of_bytes(&bytes).to_hex()));
        assert!(storage::open_child_for_removal(&directory, DECODE.as_ref()).is_err());
        assert!(storage::open_regular_rw(&door_state(&cwd).join(DECODE)).is_err());
        Ok(DelegatedLaunch {
            prepared: prepare(&cwd, "tool.exe", if request.generation == "b".repeat(64) { "interrupt" } else { "verified" }, false),
            cwd,
            environment: Default::default(),
            publications: vec![],
            connections: [ProcessRootSubpathSpec {
                root_slot: "host_root".into(),
                relative_path: "service.sock".into(),
            }].into(),
        })
    }

    fn verify_volumes(cwd: &Path) {
        let volumes: std::collections::BTreeMap<char, String> =
            serde_json::from_str(&env::var(storage::LOCAL_VOLUMES).unwrap()).unwrap();
        let root = storage::normalize(cwd).unwrap();
        let drive = root.to_str().unwrap().chars().next().unwrap();
        assert_eq!(volumes.keys().copied().collect::<Vec<_>>(), [drive]);
        let actual = octopus_file_storage::canonicalize(cwd).unwrap();
        assert_eq!(storage::normalize(&actual).unwrap(), root);
        env::set_var(storage::LOCAL_VOLUMES, "{}");
        assert_eq!(octopus_file_storage::canonicalize(cwd).unwrap(), actual);
    }

    fn door(cwd: &Path) {
        assert!(windows_process::restricted_parent().unwrap());
        assert!(env::var_os("LOCALAPPDATA").is_some_and(|path| Path::new(&path).is_absolute()));
        assert!(fs::write("output/denied", []).is_err());
        let host = cwd.parent().unwrap().join("host");
        windows_process::bind_private_acl_peers().unwrap();
        storage::verify_private_host_directory(&host).unwrap();
        storage::verify_private_host_file(&storage::open_regular(&host.join("private")).unwrap()).unwrap();
        assert_eq!(fs::read(host.join("private")).unwrap(), b"secret");
        assert!(fs::write(host.join("forbidden"), []).is_err());
        verify_volumes(cwd);
        read_slot(cwd, b"first");
        let coordinate = cwd.parent().unwrap().join("artifact");
        assert!(octopus_file_storage::canonicalize(&coordinate).is_err());
        env::set_var("UNVERIFIED_INPUT", "denied");
        let directory = storage::open_directory(&door_state(cwd)).unwrap();
        let mut input = storage::create_private_temporary_child(&directory, DECODE.as_ref()).unwrap();
        input.write_all(b"decoded call").unwrap();
        let interrupt = env::args().nth(1).as_deref() == Some("interrupt");
        let delegation = windows_process::delegate(
            DelegateRequest {
                tool: "probe".into(),
                movement_seq: 42,
                generation: (if interrupt { "b" } else { "a" }).repeat(64),
                owner_decode_hash: Some(octopus_ledger::ContentHash::of_bytes(b"decoded call").to_hex()),
            },
        )
        .unwrap();
        let job = ProcessJob::new().unwrap();
        let mut child = delegation.spawn(&job).unwrap();
        read_slot(cwd, b"third");
        drop(input);
        assert_eq!(storage::open_child(&directory, DECODE.as_ref(), false).unwrap_err().kind(),
            std::io::ErrorKind::NotFound);
        assert_eq!(job.active_processes().unwrap(), 1);
        assert!(child.process.try_wait().unwrap().is_none());
        if env::args().nth(1).as_deref() == Some("aborted") {
            job.terminate(1).unwrap();
            let status = child.process.wait().unwrap();
            assert!(!status.success());
            assert_eq!(child.process.try_wait().unwrap(), Some(status));
            assert!(child.process.resume().is_err());
            return;
        }
        child.process.resume().unwrap();
        assert!(child.process.resume().is_err());
        let mut ready = [0; 5];
        if let Err(error) = child.stdout.read_exact(&mut ready) {
            let mut diagnostic = String::new();
            child.stderr.read_to_string(&mut diagnostic).unwrap();
            panic!(
                "delegated tool could not report readiness ({error}), {}: {diagnostic}",
                child.process.wait().unwrap()
            );
        }
        assert_eq!(&ready, b"ready");
        assert!(fs::read(coordinate.join("memory")).is_err());
        storage::verify_private_directory(&cwd.join("output")).unwrap();
        if interrupt {
            job.terminate(1).unwrap();
            let status = child.process.wait().unwrap();
            assert!(!status.success());
            assert_eq!(child.process.try_wait().unwrap(), Some(status));
            return;
        }
        child.stdin.write_all(b"payload").unwrap();
        drop(child.stdin);
        let status = child.process.wait().unwrap();
        assert_eq!(child.process.try_wait().unwrap(), Some(status));
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        child.stdout.read_to_end(&mut stdout).unwrap();
        child.stderr.read_to_end(&mut stderr).unwrap();
        assert!(
            status.success(),
            "{status}: {}",
            String::from_utf8_lossy(&stderr)
        );
        assert_eq!(stdout, b"reply");
        assert_eq!(stderr, b"diagnostic");
    }

    fn tool() {
        assert!(windows_process::restricted_parent().unwrap());
        verify_volumes(&env::current_dir().unwrap());
        let artifact = env::current_dir().unwrap().parent().unwrap().join("artifact");
        assert_eq!(fs::read(artifact.join("memory")).unwrap(), b"only the tool can read this");
        assert!(fs::write(artifact.join("extra"), []).is_err());
        assert!(env::var_os("LOCALAPPDATA").is_some_and(|path| Path::new(&path).is_absolute()));
        if env::args().nth(1).as_deref() == Some("interrupt") {
            fs::write("output/interrupted", b"partial").unwrap();
            std::io::stdout().write_all(b"ready").unwrap();
            std::io::stdout().flush().unwrap();
            let _ = std::io::stdin().read_exact(&mut [0]);
            panic!("interrupted tool unexpectedly returned");
        }
        assert_eq!(env::args().nth(1).unwrap(), "verified");
        assert!(env::var_os("UNVERIFIED_INPUT").is_none());
        windows_process::bind_private_acl_peers().unwrap();
        let host = env::current_dir().unwrap().parent().unwrap().join("host");
        assert!(fs::read(host.join("private")).is_err());
        assert!(fs::write(host.join("forbidden"), []).is_err());
        let endpoint = host.join("service.sock");
        for (path, mode) in [
            (endpoint.clone(), LocalPipeMode::Bind),
            (endpoint.clone(), LocalPipeMode::Accept),
            (host.join("other.sock"), LocalPipeMode::Connect),
        ] {
            let error = open_local_pipe(&path, mode).unwrap_err();
            assert_eq!(error.kind(), std::io::ErrorKind::PermissionDenied);
        }
        drop(open_local_pipe(&endpoint, LocalPipeMode::Connect).unwrap().unwrap());
        storage::verify_private_directory(&env::current_dir().unwrap().join("output")).unwrap();
        let private = env::current_dir().unwrap().join("output").join("private");
        storage::create_private_directory(&private).unwrap();
        storage::verify_private_directory(&private).unwrap();
        let artifact = private.join("state");
        storage::create_private_file(&artifact).unwrap().write_all(b"ok").unwrap();
        assert_eq!(fs::read(artifact).unwrap(), b"ok");
        std::io::stdout().write_all(b"ready").unwrap();
        std::io::stdout().flush().unwrap();
        let mut bytes = vec![];
        std::io::stdin().read_to_end(&mut bytes).unwrap();
        assert_eq!(bytes, b"payload");
        assert!(fs::write("sibling", []).is_err());
        fs::write("output/result", &bytes).unwrap();
        print!("reply");
        eprint!("diagnostic");
    }

    pub(super) fn run() {
        let executable = env::current_exe().unwrap();
        match executable.file_name().and_then(|n| n.to_str()).unwrap() {
            LAUNCHER => std::process::exit(windows_process::run(verify).unwrap() as i32),
            "door.exe" => return door(&env::current_dir().unwrap()),
            "tool.exe" => return tool(),
            _ => {}
        }
        let fixture = tempfile::tempdir().unwrap();
        assert!(ProcessAuthoritySpec::is_reserved_environment(
            "Octopus_Windows_Local_Volumes",
            &[]
        ));
        let cwd = fixture.path().canonicalize().unwrap().join("Windows room Ω");
        storage::create_private_directory(&cwd).unwrap();
        storage::create_private_directory(&door_state(&cwd)).unwrap();
        let artifact = cwd.parent().unwrap().join("artifact");
        storage::create_private_directory(&artifact).unwrap();
        fs::write(artifact.join("memory"), b"only the tool can read this").unwrap();
        let host = cwd.parent().unwrap().join("host");
        storage::create_private_directory(&host).unwrap();
        fs::write(host.join("private"), b"secret").unwrap();
        let owner = cwd.parent().unwrap().join("owner");
        storage::create_private_directory(&owner).unwrap();
        fs::write(owner.join("private"), b"shared input").unwrap();
        fs::create_dir(owner.join("nested")).unwrap();
        fs::write(owner.join("nested/private"), b"nested").unwrap();
        let endpoint = host.canonicalize().unwrap().join("service.sock");
        let _server = windows_process::pipe::open(&endpoint, LocalPipeMode::Bind).unwrap();
        fs::create_dir(cwd.join("output")).unwrap();
        for bin in [LAUNCHER, "door.exe", "tool.exe"] {
            fs::copy(&executable, cwd.join(bin)).unwrap();
        }
        env::set_var("OCTOPUS_WINDOWS_PROCESS_AUTHORITY", cwd.join(LAUNCHER));
        storage::create_private_directory(record(&cwd).parent().unwrap()).unwrap();
        fs::write(record(&cwd).with_file_name("unrelated.json"), b"unrelated").unwrap();
        for mode in ["interrupt", "aborted", "door"] {
            fs::write(record(&cwd), b"first").unwrap();
            let prior = storage::open_regular(&record(&cwd)).unwrap();
            let process = prepare(&cwd, "door.exe", mode, true);
            let output = process
                .command()
                .env_clear()
                .envs(&process.environment)
                .env("Octopus_Windows_Local_Volumes", "invalid")
                .current_dir(&cwd)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            let current = storage::open_regular(&record(&cwd)).unwrap();
            assert_ne!(storage::identity(&current).unwrap(), storage::identity(&prior).unwrap());
            storage::verify_private_file(&current).unwrap();
            storage::verify_private_directory(&cwd.join("output")).unwrap();
            storage::verify_private_file(&storage::open_regular(&cwd.join("output/interrupted")).unwrap()).unwrap();
        }
        assert_eq!(fs::read(cwd.join("output/result")).unwrap(), b"payload");
        storage::verify_private_directory(&door_state(&cwd)).unwrap();
        storage::verify_private_directory(&owner).unwrap();
        storage::verify_private_file(&storage::open_regular(&owner.join("private")).unwrap()).unwrap();
        let private = cwd.join("output/private");
        storage::verify_private_directory(&private).unwrap();
        let state = storage::open_regular(&private.join("state")).unwrap();
        storage::verify_private_file(&state).unwrap();
    }
}
