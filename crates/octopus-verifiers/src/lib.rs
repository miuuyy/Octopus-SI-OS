#[cfg(windows)]
pub mod windows_process;
pub mod process_authority;

#[cfg(target_os = "linux")]
mod linux_process;

pub use octopus_descriptors::ProcessAuthoritySpec;
use octopus_descriptors::{Descriptor, VerifierId};
use octopus_ledger::BlobStore;
use octopus_marks::{verified_artifact_payload_bytes, VerificationInput, VerificationVerdict};
use process_authority::{PreparedProcess, ProcessAuthoritySpecExecution};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Default)]
pub struct VerifierCancellation {
    generation: std::sync::Arc<AtomicU64>,
}

impl VerifierCancellation {
    pub fn cancel_running(&self) {
        self.generation.fetch_add(1, Ordering::SeqCst);
    }

    pub fn started_now(&self) -> impl Fn() -> bool + Send + Sync + 'static {
        let generation = self.generation.clone();
        let started = generation.load(Ordering::SeqCst);
        move || generation.load(Ordering::SeqCst) != started
    }
}


#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, schemars::JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct VerifierDescriptor {
    pub id: VerifierId,
    pub package: String,
    pub script: String,
    pub authority: ProcessAuthoritySpec,
    #[serde(default)]
    pub default_params: serde_json::Value,
    /// VERIFIERS.md §3 — a package that reaches outside the system declares how
    /// long its check may run; `params.timeout_ms` may only narrow it.
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

impl Descriptor for VerifierDescriptor {
    const KIND: &'static str = "verifier";
    const SCHEMA_VERSION: u32 = 1;
    const CONTRACT_VERSION: u32 = 3;

    fn declared_name(&self) -> Option<&str> {
        Some(self.package.as_str())
    }

    fn validate(&self) -> std::result::Result<(), String> {
        if self.id.as_str().trim().is_empty() {
            return Err("verifier descriptor has empty id".to_string());
        }
        if self.package.trim().is_empty() {
            return Err(format!("verifier '{}' has empty package", self.id.as_str()));
        }
        if self.package != self.id.as_str() {
            return Err(format!(
                "verifier descriptor package '{}' must equal id '{}'",
                self.package,
                self.id.as_str()
            ));
        }
        let script = self.script.trim();
        if script.is_empty() {
            return Err(format!(
                "verifier '{}' declares an empty script name",
                self.id.as_str()
            ));
        }
        if script.contains('/') || script.contains('\\') || script == "." || script == ".." {
            return Err(format!(
                "verifier '{}' script must be a plain file name inside its own package, got {script:?}",
                self.id.as_str()
            ));
        }
        if !self.default_params.is_null() && !self.default_params.is_object() {
            return Err(format!(
                "verifier '{}' default_params must be a JSON object",
                self.id.as_str()
            ));
        }
        self.authority.validate().map_err(|error| {
            format!(
                "verifier '{}' has invalid process authority: {error}",
                self.id.as_str()
            )
        })?;
        Ok(())
    }
}

#[derive(Clone, Debug)]
pub struct VerifierPackageContext {
    pub descriptor: VerifierDescriptor,
    pub package_dir: Option<PathBuf>,
    pub repository_root: PathBuf,
    pub scratch_root: PathBuf,
}

#[derive(Clone, Debug)]
pub struct PinnedVerifierPackage {
    descriptor: VerifierDescriptor,
    repository_root: PathBuf,
    scratch_root: PathBuf,
    files: BTreeMap<String, PinnedVerifierFile>,
}

#[derive(Clone, Debug)]
struct PinnedVerifierFile {
    contents: Vec<u8>,
    executable: bool,
}

impl PinnedVerifierPackage {
    pub fn descriptor(&self) -> &VerifierDescriptor {
        &self.descriptor
    }

    pub fn closure_bytes(&self) -> Vec<u8> {
        let mut encoded = b"octopus.verifier.package.v1\0".to_vec();
        encoded.extend_from_slice(&(self.files.len() as u64).to_be_bytes());
        for (path, file) in &self.files {
            encoded.extend_from_slice(&(path.len() as u64).to_be_bytes());
            encoded.extend_from_slice(path.as_bytes());
            encoded.push(u8::from(file.executable));
            encoded.extend_from_slice(&(file.contents.len() as u64).to_be_bytes());
            encoded.extend_from_slice(&file.contents);
        }
        encoded
    }
}

pub fn pin_verifier_package(
    ctx: &VerifierPackageContext,
) -> Result<PinnedVerifierPackage, serde_json::Value> {
    let Some(package_dir) = ctx.package_dir.as_deref() else {
        return Err(serde_json::json!({
            "runner": "package_process",
            "error": "verifier package directory is unavailable to admission"
        }));
    };
    let package_metadata = std::fs::symlink_metadata(package_dir).map_err(|error| {
        serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "verifier package directory cannot be inspected",
            "source": error.to_string()
        })
    })?;
    if package_metadata.file_type().is_symlink() || !package_metadata.is_dir() {
        return Err(serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "verifier package path is not a regular directory"
        }));
    }
    let package_dir = octopus_file_storage::canonicalize(package_dir).map_err(|error| {
        serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "verifier package directory cannot be canonicalized",
            "source": error.to_string()
        })
    })?;
    let script_path = package_dir.join(&ctx.descriptor.script);
    let script_metadata = std::fs::symlink_metadata(&script_path).map_err(|error| {
        serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "package script file is missing",
            "script": script_path.display().to_string(),
            "source": error.to_string()
        })
    })?;
    if package_link(&script_metadata) || !script_metadata.is_file() {
        return Err(serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "package script is not a regular file",
            "script": script_path.display().to_string()
        }));
    }
    let script_path = octopus_file_storage::canonicalize(&script_path).map_err(|error| {
        serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "package script cannot be canonicalized",
            "source": error.to_string()
        })
    })?;
    if !script_path.starts_with(&package_dir) {
        return Err(serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "package script resolves outside its verifier package"
        }));
    }
    let files = pin_package_files(&package_dir, &ctx.descriptor)?;
    let Some(entrypoint) = files.get(&ctx.descriptor.script) else {
        return Err(serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "pinned verifier package does not contain its declared script"
        }));
    };
    validate_pinned_entrypoint(&ctx.descriptor, &entrypoint.contents)?;
    Ok(PinnedVerifierPackage {
        descriptor: ctx.descriptor.clone(),
        repository_root: ctx.repository_root.clone(),
        scratch_root: ctx.scratch_root.clone(),
        files,
    })
}

fn validate_pinned_entrypoint(
    descriptor: &VerifierDescriptor,
    contents: &[u8],
) -> Result<(), serde_json::Value> {
    if contents.starts_with(b"#!") || native_executable_header(contents) {
        return Ok(());
    }
    Err(serde_json::json!({
        "runner": "package_process",
        "verifier": descriptor.id.as_str(),
        "script": descriptor.script,
        "error": "verifier entrypoint has no explicit executable format",
        "required_contract": "The declared script must be a native executable or begin with #!/absolute/interpreter. Declare any additional executable commands in authority. The runner makes the pinned entrypoint executable; it does not infer an interpreter from the filename or script body.",
    }))
}

fn native_executable_header(contents: &[u8]) -> bool {
    #[cfg(target_os = "macos")]
    {
        matches!(
            object::FileKind::parse(contents),
            Ok(object::FileKind::MachO32
                | object::FileKind::MachO64
                | object::FileKind::MachOFat32
                | object::FileKind::MachOFat64)
        )
    }
    #[cfg(windows)]
    {
        if !contents.starts_with(b"MZ") {
            return false;
        }
        let Some(offset) = contents.get(60..64).and_then(|bytes| bytes.try_into().ok()).map(u32::from_le_bytes) else {
            return false;
        };
        contents.get(offset as usize..).is_some_and(|bytes| bytes.starts_with(b"PE\0\0"))
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        contents.starts_with(b"\x7fELF")
    }
}

fn pin_package_files(
    package_dir: &Path,
    descriptor: &VerifierDescriptor,
) -> Result<BTreeMap<String, PinnedVerifierFile>, serde_json::Value> {
    let mut files = BTreeMap::new();
    collect_package_files(package_dir, package_dir, descriptor, &mut files)?;
    Ok(files)
}

fn collect_package_files(
    package_root: &Path,
    directory: &Path,
    descriptor: &VerifierDescriptor,
    files: &mut BTreeMap<String, PinnedVerifierFile>,
) -> Result<(), serde_json::Value> {
    let entries = std::fs::read_dir(directory).map_err(|error| {
        serde_json::json!({
            "runner": "package_process",
            "verifier": descriptor.id.as_str(),
            "error": "verifier package directory cannot be read while pinning",
            "path": directory.display().to_string(),
            "source": error.to_string()
        })
    })?;
    let mut paths = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| {
            serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package directory entry cannot be read while pinning",
                "source": error.to_string()
            })
        })?;
        if entry.file_name() == octopus_file_storage::publication::COORDINATION_DIRECTORY {
            continue;
        }
        paths.push(entry.path());
    }
    paths.sort();
    for path in paths {
        let metadata = std::fs::symlink_metadata(&path).map_err(|error| {
            serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package entry cannot be inspected while pinning",
                "path": path.display().to_string(),
                "source": error.to_string()
            })
        })?;
        if package_link(&metadata) {
            return Err(serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package cannot contain symbolic links",
                "path": path.display().to_string()
            }));
        }
        if metadata.is_dir() {
            collect_package_files(package_root, &path, descriptor, files)?;
            continue;
        }
        if !metadata.is_file() {
            return Err(serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package contains a non-regular entry",
                "path": path.display().to_string()
            }));
        }
        let relative = path.strip_prefix(package_root).map_err(|error| {
            serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package entry escapes package root",
                "path": path.display().to_string(),
                "source": error.to_string()
            })
        })?;
        if relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
        {
            return Err(serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package entry has an unsafe relative path",
                "path": relative.display().to_string()
            }));
        }
        let relative = relative.to_str().ok_or_else(|| {
            serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package entry path is not valid UTF-8",
                "path": relative.display().to_string()
            })
        })?;
        let bytes = std::fs::read(&path).map_err(|error| {
            serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package entry bytes cannot be pinned",
                "path": path.display().to_string(),
                "source": error.to_string()
            })
        })?;
        let file = PinnedVerifierFile {
            contents: bytes,
            executable: package_file_executable(&metadata),
        };
        if files.insert(relative.to_string(), file).is_some() {
            return Err(serde_json::json!({
                "runner": "package_process",
                "verifier": descriptor.id.as_str(),
                "error": "verifier package has duplicate relative paths",
                "path": relative
            }));
        }
    }
    Ok(())
}

fn package_link(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(unix)]
fn package_file_executable(metadata: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn package_file_executable(_metadata: &std::fs::Metadata) -> bool {
    false
}

pub fn verify_package_process(
    ctx: &VerifierPackageContext,
    input: &VerificationInput,
    blobs: &dyn BlobStore,
) -> VerificationVerdict {
    let payload_bytes = match verified_artifact_payload_bytes(input, blobs, "package_process") {
        Ok(payload_bytes) => payload_bytes,
        Err(details) => return VerificationVerdict::failed(details),
    };
    run_verifier_process(ctx, input, payload_bytes)
}

pub fn run_verifier_process(
    ctx: &VerifierPackageContext,
    input: &VerificationInput,
    payload_bytes: Vec<u8>,
) -> VerificationVerdict {
    let pinned = match pin_verifier_package(ctx) {
        Ok(pinned) => pinned,
        Err(details) => return VerificationVerdict::failed(details),
    };
    run_pinned_verifier_process(&pinned, input, payload_bytes)
}

pub fn run_pinned_verifier_process(
    ctx: &PinnedVerifierPackage,
    input: &VerificationInput,
    payload_bytes: Vec<u8>,
) -> VerificationVerdict {
    run_pinned_verifier_process_until(ctx, input, payload_bytes, &|| false)
}

pub fn run_pinned_verifier_process_until(
    ctx: &PinnedVerifierPackage,
    input: &VerificationInput,
    payload_bytes: Vec<u8>,
    cancelled: &dyn Fn() -> bool,
) -> VerificationVerdict {
    match run_package_process(ctx, input, payload_bytes, cancelled) {
        Ok(verdict) => verdict,
        Err(details) => VerificationVerdict::failed(details),
    }
}

fn run_package_process(
    ctx: &PinnedVerifierPackage,
    input: &VerificationInput,
    payload_bytes: Vec<u8>,
    cancelled: &dyn Fn() -> bool,
) -> Result<VerificationVerdict, serde_json::Value> {
    let scratch_dir = create_scratch_dir(&ctx.descriptor, &ctx.scratch_root)?;
    let script_path = materialize_pinned_package(ctx)?;
    let payload_path = scratch_dir.path().join("payload");
    std::fs::write(&payload_path, &payload_bytes).map_err(|e| {
        serde_json::json!({
            "runner": "package_process",
            "artifact": input.artifact.id.as_str(),
            "error": "failed to write verifier payload file",
            "source": e.to_string()
        })
    })?;
    let request = script_verifier_request(input, &payload_bytes, &payload_path);
    let request_bytes = serde_json::to_vec(&request).map_err(|e| {
        serde_json::json!({
            "runner": "package_process",
            "error": "failed to encode verifier request",
            "source": e.to_string()
        })
    })?;
    let environment = verifier_environment_for(
        &ctx.descriptor.authority,
        &ctx.repository_root,
        scratch_dir.path(),
    )
    .map_err(|error| {
        serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "verifier process environment is unavailable",
            "source": error
        })
    })?;
    let available_root_slots = BTreeMap::new();
    let Some(pinned_package_dir) = script_path.parent().map(Path::to_path_buf) else {
        return Err(serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": "materialized verifier script has no package directory"
        }));
    };
    let resolved = ctx
        .descriptor
        .authority
        .resolve(
            &ctx.repository_root,
            &available_root_slots,
            &environment,
            [pinned_package_dir],
            [scratch_dir.path().to_path_buf()],
            [script_path.clone()],
            std::iter::empty(),
        )
        .map_err(|error| {
            serde_json::json!({
                "runner": "package_process",
                "verifier": ctx.descriptor.id.as_str(),
                "error": "verifier process authority could not be resolved",
                "source": error
            })
        })?;
    #[cfg(windows)]
    let (program, arguments) = windows_verifier_command(ctx, &script_path)?;
    #[cfg(not(windows))]
    let (program, arguments) = (script_path, Vec::new());
    let prepared = resolved
        .authority
        .prepare(
            &program.to_string_lossy(),
            &arguments,
            scratch_dir.path(),
            environment.get("PATH").map(OsString::as_os_str),
            &ctx.scratch_root,
        )
        .map_err(|error| {
            serde_json::json!({
                "runner": "package_process",
                "verifier": ctx.descriptor.id.as_str(),
                "error": "verifier process could not be prepared",
                "source": error
            })
        })?;
    let timeout = process_timeout_from(&ctx.descriptor, &input.params);
    let result = run_process_with_timeout(
        prepared,
        &environment,
        scratch_dir.path(),
        timeout,
        cancelled,
        Some(&request_bytes),
    );
    match result {
        Ok((true, stdout, stderr)) => script_verdict(&stdout, &stderr),
        Ok((false, _stdout, stderr)) => Err(serde_json::json!({
            "runner": "package_process",
            "error": "verifier script exited unsuccessfully",
            "stderr": stderr.trim()
        })),
        Err(mut details) => {
            if let Some(object) = details.as_object_mut() {
                object.insert("runner".into(), serde_json::json!("package_process"));
            }
            Err(details)
        }
    }
}

#[cfg(windows)]
fn windows_verifier_command(
    ctx: &PinnedVerifierPackage,
    script: &Path,
) -> Result<(PathBuf, Vec<OsString>), serde_json::Value> {
    let refused = |error: &str| serde_json::json!({
        "runner": "package_process",
        "verifier": ctx.descriptor.id.as_str(),
        "error": error,
    });
    let file = ctx.files.get(&ctx.descriptor.script).ok_or_else(|| refused("missing pinned entrypoint"))?;
    if native_executable_header(&file.contents) {
        return Ok((script.to_path_buf(), Vec::new()));
    }
    let line = file.contents.split(|byte| *byte == b'\n').next().unwrap_or_default();
    let command = std::str::from_utf8(line).ok()
        .and_then(|line| line.strip_prefix("#!"))
        .map(str::trim)
        .filter(|name| !name.is_empty() && !name.contains(char::is_whitespace))
        .ok_or_else(|| refused("Windows verifier requires one explicit executable in its shebang"))?;
    if !ctx.descriptor.authority.executable_commands.contains(command) {
        return Err(refused("verifier interpreter is not declared in executable_commands"));
    }
    Ok((PathBuf::from(command), vec![script.as_os_str().to_owned()]))
}

fn script_verifier_request(
    input: &VerificationInput,
    payload_bytes: &[u8],
    payload_path: &Path,
) -> serde_json::Value {
    serde_json::json!({
        "run": input.run.as_str(),
        "checkpoint": input.checkpoint.as_str(),
        "epoch": input.epoch,
        "mark": input.mark.as_str(),
        "artifact": {
            "id": input.artifact.id.as_str(),
            "content": input.artifact.content.to_hex()
        },
        "artifact_label": input.artifact_label,
        "params": input.params.clone(),
        "metadata": input.metadata.clone(),
        "payload_path": payload_path.display().to_string(),
        "payload_utf8": std::str::from_utf8(payload_bytes).ok()
    })
}

fn script_verdict(stdout: &[u8], stderr: &str) -> Result<VerificationVerdict, serde_json::Value> {
    let stdout = std::str::from_utf8(stdout).map_err(|e| {
        serde_json::json!({
            "runner": "package_process",
            "error": "verifier script stdout was not valid UTF-8",
            "stderr": stderr.trim(),
            "source": e.to_string()
        })
    })?;
    let value: serde_json::Value = serde_json::from_str(stdout.trim()).map_err(|e| {
        serde_json::json!({
            "runner": "package_process",
            "error": "verifier script stdout was not JSON",
            "stdout": stdout.trim(),
            "stderr": stderr.trim(),
            "source": e.to_string()
        })
    })?;
    let Some(passed) = value.get("passed").and_then(serde_json::Value::as_bool) else {
        return Err(serde_json::json!({
            "runner": "package_process",
            "error": "verifier verdict must include boolean field 'passed'",
            "verdict": value
        }));
    };
    let details = value
        .get("details")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    if passed {
        Ok(VerificationVerdict::passed(details))
    } else {
        Ok(VerificationVerdict::failed(details))
    }
}

fn process_timeout_from(descriptor: &VerifierDescriptor, params: &serde_json::Value) -> Option<Duration> {
    let requested = params.get("timeout_ms").and_then(serde_json::Value::as_u64);
    let limit = match (descriptor.timeout_ms, requested) {
        (Some(declared), Some(requested)) => requested.min(declared),
        (declared, requested) => declared.or(requested)?,
    };
    Some(Duration::from_millis(limit.max(1)))
}

const PINNED_PACKAGES_DIRECTORY: &str = "pinned";

fn materialize_pinned_package(ctx: &PinnedVerifierPackage) -> Result<PathBuf, serde_json::Value> {
    let failure = |error: &str, source: String| {
        serde_json::json!({
            "runner": "package_process",
            "verifier": ctx.descriptor.id.as_str(),
            "error": error,
            "source": source
        })
    };
    let root = ctx.scratch_root.join(PINNED_PACKAGES_DIRECTORY);
    std::fs::create_dir_all(&root)
        .map_err(|error| failure("pinned verifier package root cannot be created", error.to_string()))?;
    let key = octopus_ledger::ContentHash::of_bytes(&ctx.closure_bytes()).to_hex();
    let package_dir = root.join(&key);
    if !pinned_package_matches(ctx, &package_dir) {
        let lock_path = root.join(format!(".{key}.lock"));
        let mut lock_options = std::fs::OpenOptions::new();
        lock_options.create(true).read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            lock_options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let lock_file = lock_options
            .open(&lock_path)
            .map_err(|error| failure("pinned verifier package lock cannot be opened", error.to_string()))?;
        lock_file
            .lock()
            .map_err(|error| failure("pinned verifier package lock cannot be acquired", error.to_string()))?;
        if !pinned_package_matches(ctx, &package_dir) {
            let staging = private_tempdir(&root, ".staging-")
                .map_err(|error| failure("pinned verifier staging directory cannot be created", error.to_string()))?;
            write_pinned_package(ctx, staging.path())
                .map_err(|error| failure("pinned verifier package cannot be materialized", error))?;
            if std::fs::symlink_metadata(&package_dir).is_ok() {
                let stale = private_tempdir(&root, ".stale-")
                    .map_err(|error| failure("pinned verifier retirement directory cannot be created", error.to_string()))?;
                std::fs::rename(&package_dir, stale.path().join("package")).map_err(|error| {
                    failure("mismatched pinned verifier package cannot be replaced", error.to_string())
                })?;
            }
            std::fs::rename(staging.path(), &package_dir).map_err(|error| {
                failure("pinned verifier package cannot be installed", error.to_string())
            })?;
            if !pinned_package_matches(ctx, &package_dir) {
                return Err(failure(
                    "materialized verifier package differs from its pinned bytes",
                    package_dir.display().to_string(),
                ));
            }
        }
    }
    octopus_file_storage::canonicalize(package_dir.join(&ctx.descriptor.script))
        .map_err(|error| failure("pinned verifier script cannot be canonicalized", error.to_string()))
}

fn write_pinned_package(ctx: &PinnedVerifierPackage, staging: &Path) -> Result<(), String> {
    for (relative, file) in &ctx.files {
        let path = staging.join(relative);
        let parent = path.parent().ok_or_else(|| format!("pinned file '{relative}' has no parent"))?;
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        std::fs::write(&path, &file.contents).map_err(|error| error.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let executable = file.executable || *relative == ctx.descriptor.script;
            let mode = if executable { 0o500 } else { 0o400 };
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode))
                .map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

fn pinned_package_matches(ctx: &PinnedVerifierPackage, package_dir: &Path) -> bool {
    let mut found = BTreeMap::new();
    if collect_materialized_files(package_dir, package_dir, &mut found).is_err() {
        return false;
    }
    found.len() == ctx.files.len()
        && ctx.files.iter().all(|(relative, file)| {
            found.get(relative).is_some_and(|(contents, executable)| {
                *contents == file.contents
                    && *executable == (file.executable || (cfg!(unix) && *relative == ctx.descriptor.script))
            })
        })
}

fn collect_materialized_files(
    root: &Path,
    directory: &Path,
    found: &mut BTreeMap<String, (Vec<u8>, bool)>,
) -> Result<(), ()> {
    for entry in std::fs::read_dir(directory).map_err(|_| ())? {
        let path = entry.map_err(|_| ())?.path();
        let metadata = std::fs::symlink_metadata(&path).map_err(|_| ())?;
        if package_link(&metadata) {
            return Err(());
        }
        if metadata.is_dir() {
            collect_materialized_files(root, &path, found)?;
            continue;
        }
        if !metadata.is_file() {
            return Err(());
        }
        let relative = path.strip_prefix(root).map_err(|_| ())?.to_str().ok_or(())?.to_string();
        let contents = std::fs::read(&path).map_err(|_| ())?;
        found.insert(relative, (contents, package_file_executable(&metadata)));
    }
    Ok(())
}

fn private_tempdir(root: &Path, prefix: &str) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir_in(root)
}

fn create_scratch_dir(
    descriptor: &VerifierDescriptor,
    scratch_root: &Path,
) -> Result<tempfile::TempDir, serde_json::Value> {
    let failure = |error: &str, source: std::io::Error| serde_json::json!({
        "runner": "package_process",
        "verifier": descriptor.id.as_str(),
        "error": error,
        "source": source.to_string(),
    });
    std::fs::create_dir_all(scratch_root)
        .map_err(|error| failure("verifier scratch root cannot be created", error))?;
    let root = octopus_file_storage::canonicalize(scratch_root)
        .map_err(|error| failure("verifier scratch root cannot be canonicalized", error))?;
    private_tempdir(&root, "verification-")
        .map_err(|error| failure("verifier scratch directory cannot be created", error))
}

fn verifier_environment_for(
    authority: &octopus_descriptors::ProcessAuthoritySpec,
    repository_root: &Path,
    scratch_dir: &Path,
) -> Result<BTreeMap<String, OsString>, String> {
    let host_path = std::env::var_os("PATH")
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "host PATH is absent".to_string())?;
    let path = resolve_verifier_search_path(authority, repository_root, scratch_dir, &host_path);
    Ok(BTreeMap::from([("PATH".to_string(), path)]))
}

fn is_bare_command(command: &str) -> bool {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return false;
    }
    let path = Path::new(trimmed);
    !path.is_absolute() && path.components().count() == 1
}

type VerifierCommandProbeKey = (OsString, String, Vec<String>, Vec<String>, Vec<String>);

fn verifier_command_probe_cache()
-> &'static std::sync::Mutex<BTreeMap<VerifierCommandProbeKey, Option<(PathBuf, Vec<PathBuf>)>>> {
    static CACHE: std::sync::OnceLock<
        std::sync::Mutex<BTreeMap<VerifierCommandProbeKey, Option<(PathBuf, Vec<PathBuf>)>>>,
    > = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(BTreeMap::new()))
}

fn probe_sandboxed_command(
    command: &str,
    relative_paths: &[octopus_descriptors::ProcessExecutableRelativePathSpec],
    read_paths: &std::collections::BTreeSet<String>,
    optional_read_paths: &std::collections::BTreeSet<String>,
    candidate_dir: &Path,
    repository_root: &Path,
    scratch_dir: &Path,
) -> bool {
    let probe_dir = match tempfile::Builder::new()
        .prefix("command-probe-")
        .tempdir_in(scratch_dir)
    {
        Ok(dir) => dir,
        Err(_) => return false,
    };
    let candidate_path = candidate_dir.as_os_str().to_os_string();
    let spec = octopus_descriptors::ProcessAuthoritySpec {
        executable_commands: std::collections::BTreeSet::from([command.to_string()]),
        read_executable_relative_paths: relative_paths.to_vec(),
        read_paths: read_paths.clone(),
        optional_read_paths: optional_read_paths.clone(),
        sandbox_mode: octopus_descriptors::ProcessSandboxMode::Enforced,
        ..Default::default()
    };
    let environment = BTreeMap::from([("PATH".to_string(), candidate_path.clone())]);
    let Ok(resolved) = spec.resolve(
        repository_root,
        &BTreeMap::new(),
        &environment,
        std::iter::empty(),
        [probe_dir.path().to_path_buf()],
        std::iter::empty(),
        std::iter::empty(),
    ) else {
        return false;
    };
    let Ok(prepared) = resolved.authority.prepare(
        command,
        &[OsString::from("--version")],
        probe_dir.path(),
        Some(candidate_path.as_os_str()),
        probe_dir.path(),
    ) else {
        return false;
    };
    matches!(
        run_process_with_timeout(
            prepared,
            &environment,
            probe_dir.path(),
            Some(Duration::from_secs(2)),
            &|| false,
            None,
        ),
        Ok((true, _, _))
    )
}

fn resolve_verifier_search_path(
    authority: &octopus_descriptors::ProcessAuthoritySpec,
    repository_root: &Path,
    scratch_dir: &Path,
    host_path: &std::ffi::OsStr,
) -> OsString {
    if authority.sandbox_mode != octopus_descriptors::ProcessSandboxMode::Enforced {
        return host_path.to_os_string();
    }
    let directories = std::env::split_paths(host_path).collect::<Vec<_>>();
    let mut skipped_dirs = std::collections::BTreeSet::new();
    let mut selected_dirs = std::collections::BTreeSet::new();
    for command in &authority.executable_commands {
        if !is_bare_command(command) {
            continue;
        }
        let matching_dirs = directories
            .iter()
            .filter(|dir| {
                process_authority::resolve_executable(command, repository_root, Some(dir.as_os_str()))
                    .is_ok()
            })
            .cloned()
            .collect::<Vec<_>>();
        if matching_dirs.len() <= 1 {
            continue;
        }
        let relative_bindings = authority
            .read_executable_relative_paths
            .iter()
            .filter(|binding| binding.executable == *command)
            .cloned()
            .collect::<Vec<_>>();
        let key: VerifierCommandProbeKey = (
            host_path.to_os_string(),
            command.clone(),
            relative_bindings
                .iter()
                .map(|binding| binding.relative_path.clone())
                .collect(),
            authority.read_paths.iter().cloned().collect(),
            authority.optional_read_paths.iter().cloned().collect(),
        );
        let cached = verifier_command_probe_cache()
            .lock()
            .ok()
            .and_then(|cache| cache.get(&key).cloned());
        let outcome = match cached {
            Some(entry) => entry,
            None => {
                let mut failed = Vec::new();
                let mut winner = None;
                for dir in &matching_dirs {
                    if probe_sandboxed_command(
                        command,
                        &relative_bindings,
                        &authority.read_paths,
                        &authority.optional_read_paths,
                        dir,
                        repository_root,
                        scratch_dir,
                    ) {
                        winner = Some(dir.clone());
                        break;
                    }
                    failed.push(dir.clone());
                }
                let result = winner.map(|dir| (dir, failed));
                if let Ok(mut cache) = verifier_command_probe_cache().lock() {
                    if cache.len() >= 128 {
                        cache.clear();
                    }
                    cache.insert(key, result.clone());
                }
                result
            }
        };
        if let Some((winner, failed)) = outcome {
            selected_dirs.insert(winner);
            skipped_dirs.extend(failed);
        }
    }
    if skipped_dirs.is_empty() {
        return host_path.to_os_string();
    }
    let filtered = directories
        .into_iter()
        .filter(|dir| selected_dirs.contains(dir) || !skipped_dirs.contains(dir))
        .collect::<Vec<_>>();
    std::env::join_paths(filtered).unwrap_or_else(|_| host_path.to_os_string())
}

fn terminate_verifier_process(child: &mut std::process::Child) {
    #[cfg(unix)]
    {
        if let Ok(pgid) = libc::pid_t::try_from(child.id()) {
            if pgid > 0 {
                let _ = unsafe { libc::killpg(pgid, libc::SIGKILL) };
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn run_process_with_timeout(
    prepared: PreparedProcess,
    environment: &BTreeMap<String, OsString>,
    cwd: &Path,
    timeout: Option<Duration>,
    cancelled: &dyn Fn() -> bool,
    stdin_bytes: Option<&[u8]>,
) -> Result<(bool, Vec<u8>, String), serde_json::Value> {
    let executable = prepared.executable.display().to_string();
    let mut command = prepared.command();
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    let job = {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
        command.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);
        windows_process::ProcessJob::new().map_err(|err| serde_json::json!({
            "error": "failed to create verifier process job", "source": err.to_string()
        }))?
    };
    let mut child = command
        .env_clear()
        .envs(&prepared.environment)
        .envs(environment)
        .env("TMPDIR", cwd)
        .current_dir(cwd)
        .stdin(if stdin_bytes.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            serde_json::json!({
                "error": "failed to spawn verifier process",
                "executable": executable,
                "source": e.to_string()
            })
        })?;
    #[cfg(windows)]
    job.assign_and_resume(&child).map_err(|err| serde_json::json!({
        "error": "failed to start verifier in its process job", "source": err.to_string()
    }))?;
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            bytes
        })
    };
    let stdout = drain(child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let stderr = drain(child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let collect = |stdout: std::thread::JoinHandle<Vec<u8>>, stderr: std::thread::JoinHandle<Vec<u8>>| {
        let stdout = stdout.join().unwrap_or_default();
        let stderr = String::from_utf8_lossy(&stderr.join().unwrap_or_default()).into_owned();
        (stdout, stderr)
    };

    let stdin = child.stdin.take().zip(stdin_bytes.map(<[u8]>::to_vec)).map(|(mut stdin, bytes)| {
        std::thread::spawn(move || stdin.write_all(&bytes).and_then(|()| stdin.write_all(b"\n")).err())
    });

    let started = Instant::now();
    loop {
        let status = child.try_wait().map_err(|e| {
            serde_json::json!({
                "error": "failed to poll verifier process",
                "source": e.to_string()
            })
        });
        let status = match status {
            Ok(status) => status,
            Err(error) => {
                terminate_verifier_process(&mut child);
                return Err(error);
            }
        };
        if let Some(status) = status {
            #[cfg(windows)]
            drop(job);
            let (stdout, stderr) = collect(stdout, stderr);
            let stdin_error = stdin.and_then(|writer| writer.join().ok().flatten());
            if let Some(error) = stdin_error {
                return Err(serde_json::json!({
                    "error": "failed to write verifier process stdin",
                    "source": error.to_string(),
                    "exit_code": status.code(),
                    "stderr": stderr.trim()
                }));
            }
            return Ok((status.success(), stdout, stderr));
        }
        let ended = if cancelled() {
            Some(serde_json::json!({"error": "verifier process was cancelled"}))
        } else {
            timeout.filter(|timeout| started.elapsed() >= *timeout).map(|timeout| serde_json::json!({
                "error": "verifier process timed out",
                "timeout_ms": timeout.as_millis()
            }))
        };
        if let Some(error) = ended {
            terminate_verifier_process(&mut child);
            return Err(error);
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use octopus_descriptors::{ArtifactId, CheckpointId, MarkId, RunId};
    use octopus_ledger::{ArtifactRef, BlobStore, InMemoryBlobs};

    fn test_input(artifact: ArtifactRef, params: serde_json::Value) -> VerificationInput {
        VerificationInput {
            run: RunId::new("run_verifier"),
            checkpoint: CheckpointId::new("checkpoint_verifier"),
            epoch: 0,
            mark: MarkId::new("verifier.ok"),
            artifact,
            artifact_label: "payload.verifier".to_string(),
            params,
            metadata: serde_json::json!({"route": "test"}),
        }
    }

    fn package_ctx(id: &str) -> VerifierPackageContext {
        let mut authority = ProcessAuthoritySpec {
            executable_commands: std::collections::BTreeSet::from(["/bin/sh".to_string()]),
            ..ProcessAuthoritySpec::default()
        };
        if !enforced_sandbox_available() {
            authority.sandbox_mode = octopus_descriptors::ProcessSandboxMode::Disabled;
        }
        VerifierPackageContext {
            descriptor: VerifierDescriptor {
                id: VerifierId::new(id),
                package: id.to_string(),
                script: "verify.py".to_string(),
                timeout_ms: None,
                authority,
                default_params: serde_json::Value::Null,
            },
            package_dir: None,
            repository_root: std::env::temp_dir(),
            scratch_root: std::env::temp_dir()
                .join(format!("octopus-verifier-test-{}", std::process::id())),
        }
    }

    fn enforced_sandbox_available() -> bool {
        #[cfg(target_os = "macos")]
        return true;
        #[cfg(target_os = "linux")]
        return Path::new(crate::process_authority::linux::CONTROL_SOCKET).exists();
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        return false;
    }

    fn blob(bytes: &[u8]) -> (InMemoryBlobs, ArtifactRef) {
        let mut blobs = InMemoryBlobs::new();
        let hash = blobs.put(bytes);
        (
            blobs,
            ArtifactRef {
                id: ArtifactId::new("artifact.verifier"),
                content: hash,
            },
        )
    }

    #[test]
    fn concurrent_verifier_scratch_directories_are_private_and_independent() {
        let root = tempfile::tempdir().unwrap();
        let descriptor = package_ctx("check").descriptor;
        let directories = std::thread::scope(|scope| {
            let handles = (0..8).map(|_| scope.spawn(|| {
                (0..16).map(|_| create_scratch_dir(&descriptor, root.path()).unwrap())
                    .collect::<Vec<_>>()
            })).collect::<Vec<_>>();
            handles.into_iter().flat_map(|handle| handle.join().unwrap()).collect::<Vec<_>>()
        });
        let paths = directories.iter().map(|dir| dir.path().to_path_buf()).collect::<std::collections::BTreeSet<_>>();
        assert_eq!(paths.len(), 128);
        for (index, directory) in directories.iter().enumerate() {
            std::fs::write(directory.path().join("payload"), index.to_string()).unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(std::fs::metadata(directory.path()).unwrap().permissions().mode() & 0o777, 0o700);
            }
        }
        drop(directories);
        assert!(paths.iter().all(|path| !path.exists()));
    }

    #[cfg(unix)]
    #[test]
    fn pinned_package_script_is_unchanged_after_the_registry_file_moves() {
        use std::os::unix::fs::PermissionsExt;

        let package_dir = std::env::temp_dir().join(format!(
            "octopus-verifier-package-{}-{}",
            std::process::id(),
            line!()
        ));
        std::fs::create_dir_all(&package_dir).unwrap();
        let script_path = package_dir.join("verify.sh");
        let helper_path = package_dir.join("helper.sh");
        std::fs::write(
            &script_path,
            "#!/bin/sh\nscript_dir=${0%/*}\n. \"$script_dir/helper.sh\"\nverify_payload\n",
        )
        .unwrap();
        std::fs::write(
            &helper_path,
            "verify_payload() { request=$(cat); case \"$request\" in *\"hello from artifact\"*) printf '{\"passed\":true,\"details\":{\"via\":\"package_helper\"}}';; *) printf '{\"passed\":false,\"details\":{\"reason\":\"payload_missing\"}}';; esac; }\n",
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&script_path).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&script_path, permissions).unwrap();

        let (_, artifact) = blob(b"hello from artifact");
        let mut authority = ProcessAuthoritySpec {
            executable_commands: std::collections::BTreeSet::from([
                "/bin/cat".to_string(),
                "/bin/sh".to_string(),
            ]),
            ..ProcessAuthoritySpec::default()
        };
        if !enforced_sandbox_available() {
            authority.sandbox_mode = octopus_descriptors::ProcessSandboxMode::Disabled;
        }
        let ctx = VerifierPackageContext {
            descriptor: VerifierDescriptor {
                id: VerifierId::new("script_probe"),
                package: "script_probe".to_string(),
                script: "verify.sh".to_string(),
                timeout_ms: None,
                authority,
                default_params: serde_json::Value::Null,
            },
            package_dir: Some(package_dir.clone()),
            repository_root: std::env::temp_dir(),
            scratch_root: std::env::temp_dir()
                .join(format!("octopus-verifier-test-{}", std::process::id())),
        };
        let input = test_input(artifact, serde_json::json!({"timeout_ms": 2000}));
        let pinned = pin_verifier_package(&ctx).expect("the package pins before mutation");
        let pinned_closure = pinned.closure_bytes();
        std::fs::write(
            &helper_path,
            "verify_payload() { printf '{\"passed\":false,\"details\":{\"reason\":\"mutated\"}}'; }\n",
        )
        .unwrap();
        let mutated = pin_verifier_package(&ctx).expect("the mutated package pins independently");
        assert_ne!(pinned_closure, mutated.closure_bytes());
        let verdict = run_pinned_verifier_process(&pinned, &input, b"hello from artifact".to_vec());
        let _ = std::fs::remove_dir_all(&package_dir);

        assert!(verdict.passed, "unexpected verdict: {:?}", verdict.details);
        assert_eq!(
            verdict
                .details
                .get("via")
                .and_then(serde_json::Value::as_str),
            Some("package_helper")
        );
    }

    #[cfg(unix)]
    #[test]
    fn pinned_package_is_materialized_once_and_restored_before_it_runs() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let package = tempfile::tempdir().unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let script = package.path().join("verify.sh");
        std::fs::write(&script, "#!/bin/sh\ncat >/dev/null\nprintf '{\"passed\":true,\"details\":{}}'\n").unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut ctx = package_ctx("materialized_probe");
        ctx.descriptor.script = "verify.sh".to_string();
        ctx.descriptor.authority.executable_commands.insert("/bin/cat".to_string());
        ctx.package_dir = Some(package.path().to_path_buf());
        ctx.scratch_root = scratch.path().to_path_buf();
        let pinned = pin_verifier_package(&ctx).unwrap();
        let (_, artifact) = blob(b"payload");
        let input = test_input(artifact, serde_json::json!({"timeout_ms": 2000}));
        let materialized = scratch.path().join(PINNED_PACKAGES_DIRECTORY)
            .join(octopus_ledger::ContentHash::of_bytes(&pinned.closure_bytes()).to_hex())
            .join("verify.sh");

        assert!(run_pinned_verifier_process(&pinned, &input, b"payload".to_vec()).passed);
        let first = std::fs::metadata(&materialized).unwrap().ino();
        assert!(run_pinned_verifier_process(&pinned, &input, b"payload".to_vec()).passed);
        assert_eq!(std::fs::metadata(&materialized).unwrap().ino(), first);

        std::fs::set_permissions(&materialized, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::write(&materialized, "#!/bin/sh\nprintf '{\"passed\":false,\"details\":{}}'\n").unwrap();
        std::fs::write(materialized.with_file_name("planted.sh"), "#!/bin/sh\n").unwrap();
        assert!(run_pinned_verifier_process(&pinned, &input, b"payload".to_vec()).passed);
        assert!(!materialized.with_file_name("planted.sh").exists());

        let package_dir = materialized.parent().unwrap();
        std::fs::remove_dir_all(package_dir).unwrap();
        std::os::unix::fs::symlink(scratch.path().join("missing-target"), package_dir).unwrap();
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..4)
                .map(|_| scope.spawn(|| materialize_pinned_package(&pinned).unwrap()))
                .collect();
            for handle in handles {
                assert_eq!(handle.join().unwrap(), octopus_file_storage::canonicalize(&materialized).unwrap());
            }
        });
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn authored_text_verifier_requires_explicit_interpreter_and_preserves_pins() {
        use std::os::unix::fs::PermissionsExt;

        let package = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(outside.path(), "not granted").unwrap();
        let script = package.path().join("verify.py");
        let body = "import json,sys\nrequest=json.load(sys.stdin)\ntry:\n open(request['params']['outside_path']).read()\n isolated=False\nexcept PermissionError:\n isolated=True\nprint(json.dumps({'passed':request['payload_utf8']=='verified payload' and isolated,'details':{'received':request['payload_utf8'],'isolated':isolated}}))\n";
        std::fs::write(&script, body).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o644)).unwrap();
        let mut ctx = package_ctx("system_interpreter");
        ctx.package_dir = Some(package.path().to_path_buf());
        ctx.repository_root = package.path().to_path_buf();
        ctx.scratch_root = package.path().join("scratch");
        ctx.descriptor.authority.executable_commands =
            std::collections::BTreeSet::from(["/usr/bin/env".to_string(), "python3".to_string()]);
        ctx.descriptor.authority.read_executable_relative_paths = vec![
            octopus_descriptors::ProcessExecutableRelativePathSpec {
                executable: "python3".into(), relative_path: "../lib".into(),
            },
        ];
        let (_, artifact) = blob(b"verified payload");
        let input = test_input(
            artifact,
            serde_json::json!({"outside_path": outside.path()}),
        );
        let missing = run_verifier_process(&ctx, &input, b"verified payload".to_vec());
        assert!(!missing.passed);
        assert_eq!(
            missing.details["error"],
            "verifier entrypoint has no explicit executable format"
        );

        std::fs::write(&script, format!("#!/usr/bin/env python3\n{body}")).unwrap();
        assert_eq!(
            std::fs::metadata(&script).unwrap().permissions().mode() & 0o777,
            0o644
        );
        let pinned = pin_verifier_package(&ctx).unwrap();
        let pinned_closure = pinned.closure_bytes();
        let passed = run_pinned_verifier_process(&pinned, &input, b"verified payload".to_vec());
        assert!(passed.passed, "unexpected verdict: {:?}", passed.details);
        assert_eq!(passed.details["isolated"], true);
        let (_, other) = blob(b"other payload");
        let refused = run_pinned_verifier_process(
            &pinned,
            &test_input(other, input.params.clone()),
            b"other payload".to_vec(),
        );
        assert!(!refused.passed);
        assert_eq!(refused.details["received"], "other payload");

        ctx.descriptor
            .authority
            .executable_commands
            .remove("python3");
        let denied = run_verifier_process(&ctx, &input, b"verified payload".to_vec());
        assert!(
            !denied.passed,
            "undeclared env-selected command executed: {:?}",
            denied.details
        );
        ctx.descriptor
            .authority
            .executable_commands
            .insert("python3".to_string());
        std::fs::write(
            &script,
            "#!/usr/bin/env python3\nprint('{\"passed\":false,\"details\":{\"revision\":2}}')\n",
        )
        .unwrap();
        let updated = pin_verifier_package(&ctx).unwrap();
        assert_ne!(pinned_closure, updated.closure_bytes());
        let retained = run_pinned_verifier_process(&pinned, &input, b"verified payload".to_vec());
        assert!(
            retained.passed,
            "pinned code changed: {:?}",
            retained.details
        );
        let changed = run_pinned_verifier_process(&updated, &input, b"verified payload".to_vec());
        assert!(!changed.passed);
        assert_eq!(changed.details["revision"], 2);

        std::fs::write(&script, format!("#!/usr/bin/python3\n{body}")).unwrap();
        ctx.descriptor.authority.executable_commands =
            std::collections::BTreeSet::from(["/usr/bin/python3".to_string()]);
        ctx.descriptor.authority.read_executable_relative_paths[0].executable = "/usr/bin/python3".into();
        let absolute = run_verifier_process(&ctx, &input, b"verified payload".to_vec());
        assert!(
            absolute.passed,
            "explicit absolute interpreter failed: {:?}",
            absolute.details
        );

        let authoring: serde_json::Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../registry/artifact/artifact-codebase-layout/artifact.json"
        )))
        .unwrap();
        let example = &authoring["executable_authoring"]["examples"]["python_verifier"];
        ctx.descriptor = serde_json::from_value(example["descriptor"].clone()).unwrap();
        ctx.descriptor.validate().unwrap();
        std::fs::write(&script, example["source"].as_str().unwrap()).unwrap();
        let payload = br#"{"label":"example.echo.result","tool":"example.echo","ok":true,"body":{"value":"example"}}"#;
        let (blobs, artifact) = blob(payload);
        let mut input = test_input(artifact, example["params"].clone());
        let verdict = verify_package_process(&ctx, &input, &blobs);
        assert!(
            verdict.passed,
            "published example failed: {:?}",
            verdict.details
        );
        input.params["expected"] = serde_json::json!("different");
        let verdict = verify_package_process(&ctx, &input, &blobs);
        assert!(!verdict.passed);
        assert_eq!(verdict.details["observed"], "example");
    }

    #[cfg(unix)]
    #[test]
    fn only_a_declared_limit_bounds_a_verifier_process() {
        let mut descriptor = package_ctx("timing").descriptor;
        assert_eq!(process_timeout_from(&descriptor, &serde_json::Value::Null), None);
        assert_eq!(process_timeout_from(&descriptor, &serde_json::json!({"timeout_ms": 700})), Some(Duration::from_millis(700)));
        descriptor.timeout_ms = Some(60_000);
        assert_eq!(process_timeout_from(&descriptor, &serde_json::Value::Null), Some(Duration::from_secs(60)));
        assert_eq!(process_timeout_from(&descriptor, &serde_json::json!({"timeout_ms": 90_000})), Some(Duration::from_secs(60)));
    }

    #[test]
    fn verifier_stdin_failure_retains_child_exit_evidence() {
        let package = tempfile::tempdir().unwrap();
        std::fs::write(
            package.path().join("verify.sh"),
            "#!/bin/sh\nprintf 'verifier launch failed' >&2\nexit 23\n",
        )
        .unwrap();
        let mut ctx = package_ctx("stdin_failure");
        ctx.descriptor.script = "verify.sh".to_string();
        ctx.package_dir = Some(package.path().to_path_buf());
        ctx.repository_root = package.path().to_path_buf();
        ctx.scratch_root = package.path().join("scratch");
        let payload = vec![b'x'; 2 * 1024 * 1024];
        let (_, artifact) = blob(&payload);
        let verdict = run_pinned_verifier_process(
            &pin_verifier_package(&ctx).unwrap(),
            &test_input(artifact, serde_json::json!({})),
            payload,
        );
        assert!(!verdict.passed);
        assert_eq!(
            verdict.details["error"],
            "failed to write verifier process stdin"
        );
        assert_eq!(verdict.details["exit_code"], 23);
        assert_eq!(verdict.details["stderr"], "verifier launch failed");
    }

    #[test]
    fn a_cancellation_scope_ends_only_verifiers_it_started_before_the_cancel() {
        let (mine, neighbour) = (VerifierCancellation::default(), VerifierCancellation::default());
        let (running, beside) = (mine.started_now(), neighbour.started_now());
        mine.clone().cancel_running();
        assert!(running());
        assert!(!beside());
        assert!(!mine.started_now()());
    }

    #[test]
    fn verifier_process_drains_its_pipes_and_ends_on_cancellation() {
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let run = |name: &str, script: &str| {
            let package = tempfile::tempdir().unwrap();
            std::fs::write(package.path().join("verify.sh"), script).unwrap();
            let mut ctx = package_ctx(name);
            ctx.descriptor.script = "verify.sh".to_string();
            ctx.package_dir = Some(package.path().to_path_buf());
            ctx.repository_root = package.path().to_path_buf();
            ctx.scratch_root = package.path().join("scratch");
            let (_, artifact) = blob(b"payload");
            run_pinned_verifier_process_until(&pin_verifier_package(&ctx).unwrap(),
                &test_input(artifact, serde_json::json!({})), b"payload".to_vec(),
                &|| cancelled.load(Ordering::SeqCst))
        };
        let loud = run("loud", "#!/bin/sh\ni=0\nwhile [ $i -lt 4000 ]; do printf '%064d\\n' 0 >&2; i=$((i+1)); done\nprintf '{\"passed\":true}'\n");
        assert!(loud.passed, "{}", loud.details);
        let non_utf8_stderr = run("non_utf8_stderr", "#!/bin/sh\ncat >/dev/null\nprintf '\\377\\376bad\\n' >&2\nprintf '{\"passed\":true}'\n");
        assert!(non_utf8_stderr.passed, "{}", non_utf8_stderr.details);
        let non_utf8_stdout = run("non_utf8_stdout", "#!/bin/sh\ncat >/dev/null\nprintf '{\"passed\":true,\"details\":\"\\377\"}'\n");
        assert!(!non_utf8_stdout.passed);
        assert_eq!(non_utf8_stdout.details["error"], "verifier script stdout was not valid UTF-8");
        let flag = cancelled.clone();
        let canceller = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            flag.store(true, Ordering::SeqCst);
        });
        let hung = run("hung", "#!/bin/sh\nwhile :; do :; done\n");
        canceller.join().unwrap();
        assert!(!hung.passed);
        assert_eq!(hung.details["error"], "verifier process was cancelled");
    }

    #[test]
    fn package_script_verifier_fails_closed_without_package_script() {
        let (blobs, artifact) = blob(b"payload");

        let ctx = package_ctx("script_probe");
        let verdict = verify_package_process(
            &ctx,
            &test_input(artifact.clone(), serde_json::json!({})),
            &blobs,
        );
        assert!(!verdict.passed);
        assert_eq!(
            verdict
                .details
                .get("error")
                .and_then(serde_json::Value::as_str),
            Some("verifier package directory is unavailable to admission")
        );

        let mut ctx = package_ctx("script_probe");
        let empty_package = tempfile::tempdir().unwrap();
        ctx.package_dir = Some(empty_package.path().to_path_buf());
        let verdict =
            verify_package_process(&ctx, &test_input(artifact, serde_json::json!({})), &blobs);
        assert!(!verdict.passed);
        assert_eq!(
            verdict
                .details
                .get("error")
                .and_then(serde_json::Value::as_str),
            Some("package script file is missing")
        );
    }

    #[cfg(unix)]
    #[test]
    fn verifier_termination_reaps_grandchild_process_group() {
        use std::os::unix::fs::PermissionsExt;

        let (package, scratch, pid_dir) = (
            tempfile::tempdir().unwrap(),
            tempfile::tempdir().unwrap(),
            tempfile::tempdir().unwrap(),
        );
        let pid_file = pid_dir.path().join("grandchild.pid");
        let script = package.path().join("verify.sh");
        std::fs::write(
            &script,
            format!("#!/bin/sh\nsleep 30 &\nprintf '%s\\n' \"$!\" > '{}'\nwait\n", pid_file.display()),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut ctx = package_ctx("grandchild_reap_probe");
        ctx.descriptor.script = "verify.sh".to_string();
        ctx.descriptor.authority.sandbox_mode = octopus_descriptors::ProcessSandboxMode::Disabled;
        ctx.descriptor.authority.executable_commands = ["/bin/sh", "sleep"].into_iter().map(str::to_string).collect();
        ctx.package_dir = Some(package.path().to_path_buf());
        ctx.repository_root = package.path().to_path_buf();
        ctx.scratch_root = scratch.path().to_path_buf();

        let pinned = pin_verifier_package(&ctx).unwrap();
        let (_, artifact) = blob(b"{}");
        let input = test_input(artifact, serde_json::json!({"timeout_ms": 5000}));
        let verdict = run_pinned_verifier_process_until(&pinned, &input, b"{}".to_vec(), &|| {
            std::fs::read_to_string(&pid_file).is_ok_and(|content| content.ends_with('\n'))
        });
        assert!(!verdict.passed && verdict.details["error"] == "verifier process was cancelled");

        let grandchild_pid: libc::pid_t = std::fs::read_to_string(&pid_file).unwrap().trim().parse().unwrap();
        assert!(grandchild_pid > 0);
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut reaped = false;
        while Instant::now() < deadline {
            if unsafe { libc::kill(grandchild_pid, 0) } == -1
                && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
            {
                reaped = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        if !reaped {
            let _ = unsafe { libc::kill(grandchild_pid, libc::SIGKILL) };
        }
        assert!(reaped, "grandchild pid {grandchild_pid} was not reaped");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sandbox_enforced_verifier_skips_non_runnable_shim_on_path() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let (shim_dir, scratch_dir) = (temp.path().join("shims"), temp.path().join("scratch"));
        let outside_config = temp.path().join("shim-config.toml");
        for dir in [&shim_dir, &temp.path().join("lib"), &scratch_dir] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(&outside_config, "python = '3.12'\n").unwrap();
        let shim = shim_dir.join("python3");
        std::fs::write(
            &shim,
            format!("#!/bin/sh\n/bin/cat '{}' >/dev/null || exit 1\necho 'fake shim'\n", outside_config.display()),
        ).unwrap();
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).unwrap();

        let host_path = std::env::var_os("PATH").expect("host PATH");
        let combined_path = std::env::join_paths(
            std::iter::once(shim_dir.clone()).chain(std::env::split_paths(&host_path)),
        ).unwrap();
        let authority = octopus_descriptors::ProcessAuthoritySpec {
            executable_commands: std::collections::BTreeSet::from(["/usr/bin/env".into(), "python3".into()]),
            read_executable_relative_paths: vec![octopus_descriptors::ProcessExecutableRelativePathSpec {
                executable: "python3".into(),
                relative_path: "../lib".into(),
            }],
            sandbox_mode: octopus_descriptors::ProcessSandboxMode::Enforced,
            ..Default::default()
        };
        let resolved_path = resolve_verifier_search_path(&authority, temp.path(), &scratch_dir, combined_path.as_os_str());
        assert!(!std::env::split_paths(&resolved_path).any(|dir| dir == shim_dir));
        let selected = process_authority::resolve_executable("python3", temp.path(), Some(resolved_path.as_os_str()))
            .expect("runnable python3 after shim dir");
        assert_ne!(selected, shim.canonicalize().unwrap());
    }
}
