#[cfg(test)]
extern crate self as octopus_code_mode_room;

pub mod config;
pub mod continuation;

#[cfg(feature = "execution")]
mod execution;
#[cfg(feature = "execution")]
pub use execution::{CodeModeRoom, run_code_mode_room_tool_process};

use config::CodeModeConfig;
use octopus_interfaces::InterfaceInvocationEnvelope;
use octopus_tool_handlers::ToolCallArtifact;

pub fn decode_code_mode_door_artifact(
    ctx: &octopus_tool_door_runtime::InterfaceLiftContext,
    envelope: &InterfaceInvocationEnvelope,
    purpose: octopus_tool_door_runtime::ToolDoorArtifactDecodePurpose,
) -> Result<Option<ToolCallArtifact>, octopus_tool_door_runtime::ToolDoorArtifactDecodeError> {
    let checked_error = |error| match error {
        octopus_run_authoring::CheckedRunError::AwaitingResults { call_sequences } =>
            octopus_tool_door_runtime::ToolDoorArtifactDecodeError::AwaitingResults { call_sequences },
        error => octopus_tool_door_runtime::ToolDoorArtifactDecodeError::Invalid(error.to_string()),
    };
    let load_config = || -> Result<CodeModeConfig, String> {
        let bytes = octopus_interfaces::read_artifact_carrier_file_bounded(
            &ctx.interface_registry_dir().join(config::CONFIG_FILE),
            1024 * 1024,
        )
        .map_err(|e| e.to_string())?;
        serde_json::from_slice(&bytes)
            .map_err(|e| format!("code mode owner config is malformed: {e}"))
    };
    if envelope
        .read_artifact_manifest()
        .map_err(|e| e.to_string())?
        .label
        == "code_mode.frontier_ready"
    {
        let ready = continuation::read_ready(envelope)?;
        let root = octopus_tool_door_runtime::tool_door_durable_state_dir(
            ctx,
            &ready.worker_environment_id,
        )?;
        let current =
            if purpose == octopus_tool_door_runtime::ToolDoorArtifactDecodePurpose::Dispatch {
                Some(load_config()?)
            } else {
                None
            };
        if let Some(config) = current.as_ref() {
            continuation::reconcile_checked_provider_advance(ctx,&root,config,Some(envelope)).map_err(checked_error)?;
        }
        return continuation::decode_ready(
            &root,
            envelope,
            ctx.source_movement(envelope)?,
            purpose,
            current.as_ref(),
        )
        .map(Some).map_err(Into::into);
    }
    if continuation::consume_authoring_result(ctx, envelope)? {
        return Ok(None);
    }
    if continuation::is_internal_receipt(envelope)? {
        continuation::validate_internal_receipt(ctx, envelope)?;
        return Ok(None);
    }
    if let Some(worker) = continuation::result_locator(envelope)? {
        let root = octopus_tool_door_runtime::tool_door_durable_state_dir(ctx, &worker)?;
        let current =
            if purpose == octopus_tool_door_runtime::ToolDoorArtifactDecodePurpose::Dispatch {
                Some(load_config()?)
            } else {
                None
            };
        if let Some(config) = current.as_ref() {
            continuation::reconcile_checked_provider_advance(ctx,&root,config,Some(envelope)).map_err(checked_error)?;
        }
        return continuation::decode_result(
            &root,
            ctx.owner_interface(),
            envelope,
            purpose,
            current.as_ref(),
            ctx.source_movement(envelope)?,
        )
        .map(Some).map_err(Into::into);
    }
    let call =
        octopus_tool_door_runtime::default_tool_door_artifact_decoder(ctx, envelope, purpose)?;
    if purpose == octopus_tool_door_runtime::ToolDoorArtifactDecodePurpose::Dispatch {
        if let Some(call) = &call {
            let config = load_config()?;
            config.validate(ctx.owner_interface().as_str())?;
            if config.handoff.is_some() {
                let topology = config.resolve_owner_topology(envelope)?;
                continuation::validate_admitted_coauthor(ctx, envelope, &topology)?;
            }
            if config
                .continuation
                .as_ref()
                .is_some_and(|continuation| continuation.resume_tool() == call.tool)
            {
                return Err("code mode continuation accepts only the original admitted nested ToolResult artifact".into());
            }
        }
    }
    Ok(call)
}
