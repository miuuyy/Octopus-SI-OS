#[cfg(not(windows))]
fn main() {}

#[cfg(windows)]
fn main() {
    probe::run()
}

#[cfg(windows)]
mod probe {
    use octopus_descriptors::{ProcessAuthoritySpec, ProcessSandboxMode};
    use octopus_file_storage::windows as storage;
    use octopus_verifiers::process_authority::{PreparedProcess, ProcessAuthority};
    use octopus_verifiers::windows_process::{self, DelegateRequest, DelegatedLaunch, ProcessJob};
    use std::env;
    use std::fs;
    use std::io::{Read, Write};
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::process::Stdio;
    use windows_sys::Win32::System::Threading::{CREATE_SUSPENDED, DETACHED_PROCESS};

    const LAUNCHER: &str = "octopus-windows-process-authority.exe";

    fn prepare(cwd: &Path, bin: &str, argument: &str, door: bool) -> PreparedProcess {
        let allowed = if door {
            vec![cwd.join("tool.exe")]
        } else {
            vec![]
        };
        let write = if door {
            vec![]
        } else if argument == "unverified" {
            vec![cwd.to_owned()]
        } else {
            vec![cwd.join("output")]
        };
        ProcessAuthority::resolve(
            [cwd.to_owned()],
            write,
            allowed,
            [],
            [],
            [],
            false,
            false,
            false,
            door,
            false,
            ProcessSandboxMode::Enforced,
        )
        .unwrap()
        .prepare(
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
            || request.generation != "a".repeat(64)
        {
            return Err("incorrect tool identity".into());
        }
        let cwd = env::current_dir().unwrap();
        Ok(DelegatedLaunch {
            prepared: prepare(&cwd, "tool.exe", "verified", false),
            cwd,
            environment: Default::default(),
            publications: vec![],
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
        verify_volumes(cwd);
        let mut process = prepare(cwd, "tool.exe", "unverified", false);
        let delegation = windows_process::delegate(
            DelegateRequest {
                tool: "probe".into(),
                movement_seq: 42,
                generation: "a".repeat(64),
            },
            &mut process,
        )
        .unwrap();
        let job = ProcessJob::new().unwrap();
        let mut child = process
            .command()
            .env_clear()
            .envs(&process.environment)
            .env("UNVERIFIED_INPUT", "denied")
            .creation_flags(DETACHED_PROCESS | CREATE_SUSPENDED)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        delegation
            .attach(&child, &job, child.stdin.as_ref().unwrap())
            .unwrap();
        job.assign_and_resume(&child).unwrap();
        let mut ready = [0; 5];
        if let Err(error) = child.stdout.as_mut().unwrap().read_exact(&mut ready) {
            let result = child.wait_with_output().unwrap();
            panic!(
                "delegated tool could not report readiness ({error}), {}: {}",
                result.status,
                String::from_utf8_lossy(&result.stderr)
            );
        }
        assert_eq!(&ready, b"ready");
        storage::verify_private_directory(&cwd.join("output")).unwrap();
        child.stdin.take().unwrap().write_all(b"payload").unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.stdout, b"reply");
        assert_eq!(output.stderr, b"diagnostic");
    }

    fn tool() {
        assert!(windows_process::restricted_parent().unwrap());
        verify_volumes(&env::current_dir().unwrap());
        assert!(env::var_os("LOCALAPPDATA").is_some_and(|path| Path::new(&path).is_absolute()));
        assert_eq!(env::args().nth(1).unwrap(), "verified");
        assert!(env::var_os("UNVERIFIED_INPUT").is_none());
        windows_process::bind_private_acl_peers().unwrap();
        storage::verify_private_directory(&env::current_dir().unwrap().join("output")).unwrap();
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
        let cwd = fixture.path().join("Windows room Ω");
        storage::create_private_directory(&cwd).unwrap();
        fs::create_dir(cwd.join("output")).unwrap();
        for bin in [LAUNCHER, "door.exe", "tool.exe"] {
            fs::copy(&executable, cwd.join(bin)).unwrap();
        }
        env::set_var("OCTOPUS_WINDOWS_PROCESS_AUTHORITY", cwd.join(LAUNCHER));
        let process = prepare(&cwd, "door.exe", "door", true);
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
        assert_eq!(fs::read(cwd.join("output/result")).unwrap(), b"payload");
    }
}
