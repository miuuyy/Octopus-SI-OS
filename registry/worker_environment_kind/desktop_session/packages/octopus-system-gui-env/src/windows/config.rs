use std::path::Path;
use std::time::Duration;

use octopus_tool_door_runtime::ToolProcessEnvironment;
use octopus_tool_registry::ToolDescriptor;
use octopus_worker_env::{WorkerEnvKindSpec, WorkerEnvironmentFormation};
use serde::Deserialize;

pub(crate) use crate::app_authorization::AppApprovalConfig;

const CONFIG_FILE: &str = "desktop.json";
pub(crate) const SLOT: &str = "desktop_native_host_root";
pub(crate) const SECRET: &str = "secrets/desktop-native-host.auth";
pub(crate) const ENDPOINT: &str = "engine.sock";
use crate::windows_wire::WIRE;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Transport {
    wire: String,
    host_root_slot: String,
    request_timeout_ms: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct DesktopConfig {
    schema_version: u32,
    transport: Transport,
    pub app_approval: AppApprovalConfig,
}

impl DesktopConfig {
    pub fn read(root: &Path) -> Result<Self, String> {
        let bytes = octopus_interfaces::read_artifact_carrier_file_bounded(
            &root.join(CONFIG_FILE),
            64 * 1024,
        )
        .map_err(|error| error.to_string())?;
        let config: Self = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
        config.validate()?;
        Ok(config)
    }

    pub fn load_formed(
        environment: &ToolProcessEnvironment,
        formation: &WorkerEnvironmentFormation,
        kind: &WorkerEnvKindSpec,
    ) -> Result<Self, String> {
        let config: Self = environment.load_formed_json_sidecar(formation, kind, CONFIG_FILE)?;
        config.validate()?;
        Ok(config)
    }

    fn validate(&self) -> Result<(), String> {
        if self.schema_version != 1
            || self.transport.wire != WIRE
            || self.transport.host_root_slot != SLOT
            || !(1..=30_000).contains(&self.transport.request_timeout_ms)
            || self.app_approval.operator_interface.as_str().is_empty()
            || self.app_approval.resume_tool.trim().is_empty()
        {
            return Err("invalid Windows desktop transport or approval configuration".into());
        }
        Ok(())
    }

    pub fn timeout(&self) -> Duration {
        Duration::from_millis(self.transport.request_timeout_ms)
    }

    pub fn validate_process_inputs(&self, descriptor: &ToolDescriptor) -> Result<(), String> {
        let process = &descriptor.process;
        let authority = octopus_descriptors::ProcessAuthoritySpec {
            allow_local_ipc: true,
            ..Default::default()
        };
        if !process.env.is_empty()
            || !process.inherit_env.is_empty()
            || !process.inherit_env_from_interface.is_empty()
            || process.authority != authority
            || process.private_read_subpaths.len() != 1
            || !process.private_read_subpaths.iter().any(|entry| {
                entry.path == SECRET
                    && entry.optional
                    && entry.connect.as_ref().is_some_and(|connect| {
                        connect.root_slot == SLOT && connect.relative_path == ENDPOINT
                    })
            })
        {
            return Err("Windows desktop tools require the exact private client connection and local IPC authority".into());
        }
        Ok(())
    }
}
