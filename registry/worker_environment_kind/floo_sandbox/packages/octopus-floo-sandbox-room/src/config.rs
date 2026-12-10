use std::time::Duration;

use octopus_tool_door_runtime::ToolProcessEnvironment;
use octopus_worker_env::{WorkerEnvKindSpec, WorkerEnvironmentFormation};
use serde::{Deserialize, Serialize};

pub(crate) const CONFIG_FILE: &str = "floo.json";
const MAX_REQUEST_TIMEOUT_MS: u64 = 600_000;
const MAX_CAPTURE_BYTES: usize = 64 * 1024 * 1024;
const MAX_SANDBOX_TIMEOUT_SECONDS: u64 = 86_400;

/// Instance configuration for one Floo sandbox door, declared by the
/// `floo_sandbox` worker environment kind and carried in the door's folder
/// as `floo.json` (see `registry/interface/system_floo_sandbox/floo.json`).
///
/// The Floo API key itself is never part of this file: the tool process
/// reads it from the `FLOO_API_KEY` environment variable, the same variable
/// the `floo-sandbox` SDK reads, with `FLOO_API_URL` and `FLOO_ORG_ID` as
/// the optional overrides the SDK also honors.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FlooSandboxConfig {
    schema_version: u32,
    #[serde(default = "default_api_url")]
    pub(crate) api_url: String,
    #[serde(default)]
    pub(crate) org_id: Option<String>,
    pub(crate) app_name: String,
    pub(crate) dockerfile: String,
    #[serde(default = "default_sandbox_timeout_seconds")]
    pub(crate) sandbox_timeout_seconds: u64,
    #[serde(default = "default_request_timeout_ms")]
    pub(crate) request_timeout_ms: u64,
    #[serde(default = "default_max_output_bytes")]
    pub(crate) max_output_bytes: usize,
    #[serde(default = "default_max_file_bytes")]
    pub(crate) max_file_bytes: usize,
    #[serde(default)]
    pub(crate) env_override_allowlist: Vec<String>,
}

impl FlooSandboxConfig {
    pub(crate) fn load_formed(
        environment: &ToolProcessEnvironment,
        formation: &WorkerEnvironmentFormation,
        kind: &WorkerEnvKindSpec,
    ) -> Result<Self, String> {
        let config: Self = environment.load_formed_json_sidecar(formation, kind, CONFIG_FILE)?;
        config.validate()?;
        Ok(config)
    }

    /// The API base URL: `FLOO_API_URL` wins over the configured value, as
    /// in the `floo-sandbox` SDK.
    pub(crate) fn api_url(&self) -> String {
        std::env::var("FLOO_API_URL")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| self.api_url.clone())
    }

    /// The org the calls act in: `FLOO_ORG_ID` wins over the configured
    /// value, as in the `floo-sandbox` SDK. A key that belongs to one org
    /// needs neither.
    pub(crate) fn org_id(&self) -> Option<String> {
        std::env::var("FLOO_ORG_ID")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .or_else(|| self.org_id.clone())
    }

    pub(crate) fn api_key() -> Result<String, String> {
        std::env::var("FLOO_API_KEY")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .ok_or_else(|| {
                "no Floo API key: set FLOO_API_KEY for the floo_sandbox tool process".to_string()
            })
    }

    pub(crate) fn timeout(&self) -> Duration {
        Duration::from_millis(self.request_timeout_ms)
    }

    pub(crate) fn identity(&self) -> Result<String, String> {
        let bytes = serde_json::to_vec(self)
            .map_err(|error| format!("floo sandbox config identity failed: {error}"))?;
        Ok(blake3::hash(&bytes).to_hex().to_string())
    }

    pub(crate) fn admits_env_override(&self, key: &str) -> bool {
        self.env_override_allowlist
            .iter()
            .any(|allowed| allowed == key)
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1 {
            return Err(format!(
                "floo sandbox config has schema_version {}, expected 1",
                self.schema_version
            ));
        }
        let api_url = self.api_url();
        if api_url.trim() != api_url || api_url.is_empty() {
            return Err("floo sandbox api_url is empty or padded".to_string());
        }
        let url = reqwest::Url::parse(&api_url)
            .map_err(|error| format!("floo sandbox api_url is invalid: {error}"))?;
        if url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(
                "floo sandbox api_url must have a host and no credentials, query, or fragment"
                    .to_string(),
            );
        }
        if url.scheme() != "https" && !url_is_loopback(&url) {
            return Err(
                "floo sandbox api_url must use https outside the loopback host".to_string(),
            );
        }
        if self.app_name.trim() != self.app_name || self.app_name.is_empty() {
            return Err("floo sandbox app_name is empty or padded".to_string());
        }
        if self.dockerfile.trim().is_empty() {
            return Err("floo sandbox dockerfile is empty".to_string());
        }
        if self.sandbox_timeout_seconds == 0
            || self.sandbox_timeout_seconds > MAX_SANDBOX_TIMEOUT_SECONDS
        {
            return Err(format!(
                "floo sandbox sandbox_timeout_seconds must be in 1..={MAX_SANDBOX_TIMEOUT_SECONDS}"
            ));
        }
        if self.request_timeout_ms == 0 || self.request_timeout_ms > MAX_REQUEST_TIMEOUT_MS {
            return Err(format!(
                "floo sandbox request_timeout_ms must be in 1..={MAX_REQUEST_TIMEOUT_MS}"
            ));
        }
        validate_capture_limit("max_output_bytes", self.max_output_bytes)?;
        validate_capture_limit("max_file_bytes", self.max_file_bytes)?;
        let mut seen = std::collections::BTreeSet::new();
        for key in &self.env_override_allowlist {
            if !valid_env_key(key) {
                return Err(format!(
                    "floo sandbox env_override_allowlist contains invalid key '{key}'"
                ));
            }
            if !seen.insert(key) {
                return Err(format!(
                    "floo sandbox env_override_allowlist repeats key '{key}'"
                ));
            }
        }
        Ok(())
    }
}

fn url_is_loopback(url: &reqwest::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

fn valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    matches!(chars.next(), Some('_' | 'A'..='Z' | 'a'..='z'))
        && chars.all(|character| matches!(character, '_' | 'A'..='Z' | 'a'..='z' | '0'..='9'))
}

fn validate_capture_limit(field: &str, value: usize) -> Result<(), String> {
    if !(1024..=MAX_CAPTURE_BYTES).contains(&value) {
        return Err(format!(
            "floo sandbox {field} must be in 1024..={MAX_CAPTURE_BYTES}"
        ));
    }
    Ok(())
}

fn default_api_url() -> String {
    "https://api.getfloo.com".to_string()
}

fn default_sandbox_timeout_seconds() -> u64 {
    600
}

fn default_request_timeout_ms() -> u64 {
    120_000
}

fn default_max_output_bytes() -> usize {
    8 * 1024 * 1024
}

fn default_max_file_bytes() -> usize {
    8 * 1024 * 1024
}
