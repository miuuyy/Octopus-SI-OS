use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const BINARY: &str = if cfg!(windows) { "codex.exe" } else { "codex" };

pub const MANAGED_CLI_RECEIPT: &str = "codex-cli-receipt.json";

#[derive(Deserialize)]
struct ManagedRelease {
    source_tag_object: String,
    tag: String,
    version: String,
    schemas: BTreeMap<String, String>,
    platforms: BTreeMap<String, PlatformRelease>,
    legal: BTreeMap<String, Attribution>,
    notifications: NotificationPolicy,
}

#[derive(Deserialize)]
struct PlatformRelease {
    archive_sha256: String,
    companions: BTreeMap<String, CompanionRelease>,
}

#[derive(Deserialize)]
struct CompanionRelease {
    archive_sha256: String,
}

#[derive(Deserialize)]
struct Attribution {
    sha256: String,
}

#[derive(Deserialize)]
struct NotificationPolicy {
    opt_out: Vec<String>,
}

static RELEASE: LazyLock<ManagedRelease> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../managed-cli/release.json"))
        .expect("invalid managed Codex release manifest")
});

pub(crate) fn notification_opt_out() -> Vec<String> {
    RELEASE.notifications.opt_out.clone()
}

fn platform_release() -> Result<&'static PlatformRelease, String> {
    let target = match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => "darwin-arm64",
        ("macos", "x86_64") => "darwin-x64",
        ("linux", "aarch64") => "linux-arm64",
        ("linux", "x86_64") => "linux-x64",
        ("windows", "aarch64") => "win32-arm64",
        ("windows", "x86_64") => "win32-x64",
        (os, arch) => return Err(format!("no managed Codex release for {os}/{arch}")),
    };
    RELEASE
        .platforms
        .get(target)
        .ok_or_else(|| format!("no managed Codex release for {target}"))
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ManagedCliImport {
    pub executable: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedCliReceipt {
    pub schema_version: u32,
    pub version: String,
    pub release_url: String,
    pub archive_sha256: String,
    pub executable: String,
    pub executable_sha256: String,
    pub executable_bytes: u64,
    pub schema_baseline: String,
    pub schemas: BTreeMap<String, String>,
    pub legal: BTreeMap<String, String>,
    pub signing: Option<ManagedCliSigning>,
    pub companions: BTreeMap<String, ManagedCliCompanion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub windows_source: Option<WindowsSource>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct WindowsSource {
    tag_object: String,
    windows_home_sha256: String,
    build_sha256: String,
}

fn windows_source() -> Option<WindowsSource> {
    cfg!(all(windows, target_arch = "x86_64")).then(|| WindowsSource {
        tag_object: RELEASE.source_tag_object.clone(),
        windows_home_sha256: hex::encode(Sha256::digest(include_bytes!("../managed-cli/windows_home.rs"))),
        build_sha256: hex::encode(Sha256::digest(include_bytes!("../managed-cli/windows-build.cjs"))),
    })
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedCliCompanion {
    pub archive_sha256: String,
    pub executable: String,
    pub executable_sha256: String,
    pub executable_bytes: u64,
    pub signing: Option<ManagedCliSigning>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ManagedCliSigning {
    pub kind: String,
    pub before_sha256: String,
}

fn sha256_hex(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub fn verify_managed_cli(binary: &Path) -> Result<ManagedCliReceipt, String> {
    let fail = |error: &str| format!("managed Codex CLI '{}': {error}", binary.display());
    let directory = binary
        .parent()
        .ok_or_else(|| fail("binary has no directory"))?;
    let receipt_path = directory.join(MANAGED_CLI_RECEIPT);
    let metadata = std::fs::symlink_metadata(&receipt_path).map_err(|_| {
        fail("distribution receipt is missing; install the Octopus provider package instead of a global CLI")
    })?;
    if !metadata.is_file() || metadata.len() > 64 * 1024 {
        return Err(fail("distribution receipt must be a bounded regular file"));
    }
    let receipt: ManagedCliReceipt = serde_json::from_slice(
        &std::fs::read(&receipt_path).map_err(|error| fail(&error.to_string()))?,
    )
    .map_err(|error| fail(&error.to_string()))?;
    if receipt.version != RELEASE.version
        || receipt.schema_baseline != RELEASE.tag
        || receipt.schema_baseline != crate::CODEX_SCHEMA_BASELINE
        || receipt.schemas != RELEASE.schemas
    {
        return Err(fail(&format!(
            "receipt for Codex {} does not match the provider's pinned release {} and protocol schemas; install the matching provider and managed CLI together",
            receipt.version, RELEASE.version
        )));
    }
    let platform = platform_release().map_err(|error| fail(&error))?;
    if receipt.schema_version != 2
        || receipt.windows_source != windows_source()
        || receipt.executable != BINARY
        || binary.file_name() != Some(std::ffi::OsStr::new(BINARY))
        || receipt.schema_baseline != format!("rust-v{}", receipt.version)
        || receipt.release_url
            != format!(
                "https://github.com/openai/codex/releases/tag/rust-v{}",
                receipt.version
            )
        || receipt.archive_sha256 != platform.archive_sha256
        || !sha256_hex(&receipt.executable_sha256)
        || receipt.executable_bytes == 0
        || receipt.executable_bytes > 512 * 1024 * 1024
        || crate::compatibility::release_version(&receipt.version).is_err()
        || receipt.legal.len() != RELEASE.legal.len()
        || RELEASE
            .legal
            .iter()
            .any(|(name, evidence)| receipt.legal.get(name) != Some(&evidence.sha256))
        || receipt
            .signing
            .as_ref()
            .is_some_and(|signing| signing.kind != "ad-hoc" || !sha256_hex(&signing.before_sha256))
        || receipt.companions.len() != platform.companions.len()
        || platform.companions.iter().any(|(name, asset)| {
            receipt
                .companions
                .get(name)
                .map(|item| &item.archive_sha256)
                != Some(&asset.archive_sha256)
        })
    {
        return Err(fail(
            "distribution receipt has invalid release or integrity evidence",
        ));
    }
    for (name, expected) in &receipt.legal {
        let path = directory.join(name);
        let metadata = std::fs::symlink_metadata(&path)
            .map_err(|error| fail(&format!("upstream {name} is missing: {error}")))?;
        if !metadata.is_file() || metadata.len() == 0 || metadata.len() > 64 * 1024 {
            return Err(fail("upstream attribution must be a bounded regular file"));
        }
        let bytes = std::fs::read(path).map_err(|error| fail(&error.to_string()))?;
        if hex::encode(Sha256::digest(bytes)) != *expected {
            return Err(fail(
                "upstream attribution differs from its attested SHA-256",
            ));
        }
    }
    verify_executable(binary, receipt.executable_bytes, &receipt.executable_sha256)?;
    for (name, companion) in &receipt.companions {
        if companion.executable != format!("{name}{}", std::env::consts::EXE_SUFFIX)
            || !sha256_hex(&companion.executable_sha256)
            || companion.executable_bytes == 0
            || companion.executable_bytes > 512 * 1024 * 1024
            || companion.signing.as_ref().is_some_and(|signing| {
                signing.kind != "ad-hoc" || !sha256_hex(&signing.before_sha256)
            })
        {
            return Err(fail("companion receipt has invalid integrity evidence"));
        }
        verify_executable(
            &directory.join(&companion.executable),
            companion.executable_bytes,
            &companion.executable_sha256,
        )?;
    }
    Ok(receipt)
}

fn verify_executable(
    binary: &Path,
    expected_bytes: u64,
    expected_hash: &str,
) -> Result<(), String> {
    let fail = |error: &str| format!("managed Codex executable '{}': {error}", binary.display());
    let before = std::fs::symlink_metadata(binary).map_err(|error| fail(&error.to_string()))?;
    if !before.is_file() || before.len() != expected_bytes {
        return Err(fail("binary must be a regular file matching its receipt"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if before.permissions().mode() & 0o111 == 0 {
            return Err(fail("binary is not executable"));
        }
    }
    let mut file = std::fs::File::open(binary).map_err(|error| fail(&error.to_string()))?;
    let mut hash = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| fail(&error.to_string()))?;
        if count == 0 {
            break;
        }
        hash.update(&buffer[..count]);
    }
    let after = std::fs::symlink_metadata(binary).map_err(|error| fail(&error.to_string()))?;
    if before.len() != after.len()
        || before.modified().ok() != after.modified().ok()
        || !after.is_file()
        || hex::encode(hash.finalize()) != expected_hash
    {
        return Err(fail("binary changed or differs from its attested SHA-256"));
    }
    Ok(())
}

impl ManagedCliImport {
    fn relative_path(&self) -> Result<PathBuf, String> {
        let relative = self
            .executable
            .strip_prefix("interface://")
            .ok_or_else(|| {
                "managed Codex CLI requires an explicit interface:// executable import".to_string()
            })?;
        let components = relative.split('/').collect::<Vec<_>>();
        if components.len() < 4
            || components.last() != Some(&BINARY)
            || components[1] != "packages"
            || components.iter().any(|component| {
                component.is_empty()
                    || *component == "."
                    || *component == ".."
                    || !component.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')
                    })
            })
        {
            return Err("managed Codex CLI import has invalid owner or path components".into());
        }
        Ok(PathBuf::from(relative))
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        self.relative_path().map(|_| ())
    }

    pub(crate) fn resolve(&self) -> Result<PathBuf, String> {
        let raw = std::env::var("OCTOPUS_ROOT_SLOTS_JSON").map_err(|_| {
            "managed Codex CLI requires the declared registry_interface_root slot".to_string()
        })?;
        let slots: std::collections::BTreeMap<String, PathBuf> = serde_json::from_str(&raw)
            .map_err(|error| format!("managed Codex CLI root slots are malformed: {error}"))?;
        let root = slots
            .get("registry_interface_root")
            .filter(|root| root.is_absolute())
            .ok_or_else(|| {
                "managed Codex CLI has no absolute registry_interface_root".to_string()
            })?;
        self.resolve_in(root)
    }

    pub(crate) fn resolve_in(&self, root: &Path) -> Result<PathBuf, String> {
        let relative = self.relative_path()?;
        let canonical_root = octopus_file_storage::canonicalize(root)
            .map_err(|error| format!("managed Codex registry root is unavailable: {error}"))?;
        let binary = root.join(relative);
        let canonical_binary = octopus_file_storage::canonicalize(&binary)
            .map_err(|error| format!("managed Codex import is unavailable: {error}"))?;
        if !canonical_binary.starts_with(canonical_root) {
            return Err(
                "managed Codex executable import escapes its declared registry root".into(),
            );
        }
        verify_managed_cli(&binary)?;
        Ok(canonical_binary)
    }
}

#[cfg(test)]
#[path = "../tests/support/managed_cli_import.rs"]
mod tests;
