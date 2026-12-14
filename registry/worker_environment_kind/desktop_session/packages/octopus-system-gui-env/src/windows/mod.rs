mod approval;
mod evidence;
pub(crate) mod files;
mod transport;

use crate::windows_wire::valid_hex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use octopus_interfaces::InterfaceInvocationEnvelope;
use octopus_tool_door_runtime::{
    room::admitted_tool, ToolProcessEnvironment, WorkerEnvironmentReleaseContext,
};
use octopus_tool_handlers::{ToolCallArtifact, ToolResultError};
use octopus_tool_registry::ToolDescriptor;
use octopus_worker_env::WorkerEnvironmentFormation;
use serde_json::{json, Value};

pub use approval::decode_gui_door_artifact;
pub use files::prepare_private_desktop_host;

use crate::app_authorization::{create_record, OriginalCall};
use crate::config::{DesktopConfig, SECRET};
use crate::{DesktopOperation, SystemGuiEnv, ROOM, SUBSTRATE_FAMILY};

const MAX_SEQUENCE: u64 = 9_007_199_254_740_991;
const CONTACT: &str = "desktop-host-contact.json";

fn invalid(message: impl ToString) -> ToolResultError {
    ToolResultError::new("invalid_desktop_invocation", message.to_string())
}

fn authorize(
    config: &DesktopConfig,
    formation: &WorkerEnvironmentFormation,
    envelope: &InterfaceInvocationEnvelope,
    call: &ToolCallArtifact,
    sequence: u64,
    descriptor: &ToolDescriptor,
    operation: DesktopOperation,
) -> Result<Value, ToolResultError> {
    use DesktopOperation::*;
    if !matches!(
        operation,
        Status
            | Control
            | Cancel
            | Apps
            | AppLaunch
            | AppState
            | AppResume
            | AppClick
            | AppDrag
            | AppScroll
            | AppHotkey
            | AppKey
            | AppType
            | AppPaste
            | AppSetValue
            | AppSecondaryAction
    ) {
        return Err(invalid("This desktop operation is unavailable on Windows."));
    }
    admitted_tool(ROOM, envelope, call).map_err(invalid)?;
    let runtime = envelope.runtime().map_err(invalid)?;
    let approval = &config.app_approval;
    let bytes =
        octopus_descriptors::canonical_bytes(&serde_json::to_value(descriptor).map_err(invalid)?);
    if !(1..=MAX_SEQUENCE).contains(&sequence)
        || !call.arguments.is_object()
        || call
            .correlation_id
            .as_ref()
            .is_none_or(|id| id.trim().is_empty())
        || formation.door_interface != descriptor.interface
        || runtime.interface != formation.door_interface
        || runtime.worker != formation.worker
        || !formation.requires_release
        || !formation.granted_tools.contains(&call.tool)
        || formation
            .tool_descriptor_hashes
            .get(&call.tool)
            .map(String::as_str)
            != Some(blake3::hash(&bytes).to_hex().as_str())
        || (operation == AppResume) != (call.tool == approval.resume_tool)
        || (!matches!(operation, Status | Control | Cancel | Apps)
            && (!formation.granted_tools.contains(&approval.resume_tool)
                || !formation
                    .tool_descriptor_hashes
                    .contains_key(&approval.resume_tool)))
    {
        return Err(invalid(
            "The desktop call does not match its admitted descriptor and room.",
        ));
    }
    Ok(json!({
        "request_kind":"invocation","source_movement_seq":sequence,
        "artifact_content_hash":envelope.artifact.content.to_hex(),
        "formation":formation,"run_id":formation.run,
        "tool":{"id":call.tool,"operation":descriptor.handler_config["operation"]},
        "tool_descriptor":STANDARD.encode(bytes),"arguments":call.arguments,"correlation_id":call.correlation_id,
        "operator_interface":approval.operator_interface,"resume_tool":approval.resume_tool,
    }))
}

pub(super) async fn invoke(
    environment: &ToolProcessEnvironment,
    config: &DesktopConfig,
    formation: &WorkerEnvironmentFormation,
    envelope: &InterfaceInvocationEnvelope,
    call: &ToolCallArtifact,
    sequence: u64,
    descriptor: &ToolDescriptor,
    operation: DesktopOperation,
) -> Result<Value, ToolResultError> {
    let mut body = authorize(
        config, formation, envelope, call, sequence, descriptor, operation,
    )?;
    let continuation = if operation == DesktopOperation::AppResume {
        let continuation =
            approval::Continuation::load(environment, config, formation, envelope, call, sequence)
                .map_err(invalid)?;
        body["resume"] = continuation.wire.clone();
        Some(continuation)
    } else {
        None
    };
    let result = async {
        let path = environment.private_reads.get(SECRET).ok_or_else(|| {
            ToolResultError::new(
                "desktop_host_unavailable",
                "Open this Home in the Octopus Windows client to use Computer Use.",
            )
        })?;
        let connection = files::connection(path)
            .map_err(|error| ToolResultError::new("desktop_host_unavailable", error))?;
        let generation = &connection.generation;
        let contact = environment
            .durable_var_dir
            .as_ref()
            .ok_or_else(|| invalid("missing desktop formation directory"))?
            .join(CONTACT);
        if !contact.try_exists().map_err(invalid)? {
            create_record(&contact, &json!({"formation_pin":formation.formation_pin}))
                .map_err(invalid)?;
        }
        if let Some(continuation) = &continuation {
            continuation.begin(environment, generation)?;
        }
        let result = transport::exchange(&connection, body, config.timeout()).await?;
        if let Some(target) = result.get("approval_required") {
            if result.as_object().is_none_or(|object| object.len() != 1)
                || !matches!(
                    operation,
                    DesktopOperation::AppState | DesktopOperation::AppLaunch
                )
            {
                return Err(transport::uncertain());
            }
            let original = OriginalCall {
                run: formation.run.clone(),
                ee: formation.ee.clone(),
                worker: formation.worker.clone(),
                door_interface: formation.door_interface.clone(),
                tool: call.tool.clone(),
                correlation_id: call
                    .correlation_id
                    .clone()
                    .ok_or_else(|| invalid("missing application correlation"))?,
                arguments: call.arguments.clone(),
                source_movement_seq: sequence,
                source_artifact: envelope.artifact.clone(),
            };
            return approval::request(
                environment,
                config,
                formation,
                envelope,
                original,
                operation,
                generation,
                target.clone(),
            )
            .map_err(|error| ToolResultError::new("desktop_approval_failed", error));
        }
        let (effective, arguments) = match &continuation {
            Some(cont) => (
                if cont.request.application.instance.is_some() {
                    DesktopOperation::AppState
                } else {
                    DesktopOperation::AppLaunch
                },
                &cont.request.original.arguments,
            ),
            None => (operation, &call.arguments),
        };
        evidence::project(
            envelope,
            effective,
            arguments,
            generation,
            continuation.as_ref(),
            result,
        )
    }
    .await;
    match continuation {
        Some(continuation) => Ok(continuation.result(result)),
        None => result,
    }
}

pub(super) async fn release(
    environment: &ToolProcessEnvironment,
    context: WorkerEnvironmentReleaseContext<'_>,
) -> Result<(), String> {
    let config = DesktopConfig::load_formed(environment, context.formation, context.kind)?;
    let Some(path) = environment.private_reads.get(SECRET) else {
        let contact = environment
            .durable_var_dir
            .as_ref()
            .ok_or("missing desktop formation directory")?
            .join(CONTACT);
        if contact.try_exists().map_err(|error| error.to_string())? {
            return Err(
                "Open this Home in the Windows client to release its Computer Use room.".into(),
            );
        }
        return Ok(());
    };
    let connection = files::connection(path)?;
    let result = transport::exchange(&connection, json!({
        "request_kind":"release_formation","formation":context.formation,"release_mode":context.mode,
    }), config.timeout()).await.map_err(|error| format!("{}: {}", error.code, error.message))?;
    if result != json!({"status":"released"}) && result != json!({"status":"already_absent"}) {
        return Err("missing Windows desktop release acknowledgement".into());
    }
    Ok(())
}

pub(super) fn outcome(
    body: &Result<Value, ToolResultError>,
) -> (&'static str, bool, Option<String>) {
    match body {
        Err(error) => ("failed", false, Some(error.message.clone())),
        Ok(value) if value.get("operator_request").is_some() => ("awaiting_approval", true, None),
        Ok(value) if value.pointer("/original_result/ok") == Some(&Value::Bool(false)) => (
            "failed",
            false,
            value
                .pointer("/original_result/error/message")
                .and_then(Value::as_str)
                .map(str::to_string),
        ),
        Ok(value) if value.pointer("/evidence/enabled") == Some(&Value::Bool(false)) => {
            ("disabled", true, None)
        }
        Ok(value) if value.pointer("/evidence/control").and_then(Value::as_str) == Some("busy") => {
            ("busy", true, None)
        }
        Ok(_) => ("ready", true, None),
    }
}

impl SystemGuiEnv {
    pub(super) fn live_state(
        &self,
        formation: &WorkerEnvironmentFormation,
        _config: &DesktopConfig,
        sequence: u64,
        status: &str,
        detail: Option<String>,
    ) -> Value {
        json!({
            "schema_version": 1,
            "worker_environment_id": formation.worker_environment_id,
            "worker_environment_kind": formation.worker_environment_kind,
            "substrate_family": SUBSTRATE_FAMILY,
            "source_movement_seq": sequence,
            "status":status, "detail":detail,
            "viewer":{"protocol":"desktop_session.windows.v1","protocol_version":1}
        })
    }
}
