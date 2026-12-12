use super::*;

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DecodedCall {
    movement_digest: String,
    source_label: String,
    descriptor_hash: String,
    tool: String,
    correlation_id: String,
    arguments: serde_json::Value,
}

pub(super) fn capture(
    ctx: &InterfaceLiftContext,
    source: &Movement,
    envelope: &InterfaceInvocationEnvelope,
    decoder: Option<ToolDoorArtifactDecoder>,
    pins: &BTreeMap<String, String>,
    invocation: Option<(&ToolResultTarget, &serde_json::Value)>,
    maximum: u64,
) -> Result<Option<Vec<u8>>, String> {
    let ctx = ctx.with_source_movement(source.clone());
    ctx.source_movement(envelope)?;
    if let Some(call) = decode_tool_call(envelope)? {
        if let Some((target, arguments)) = invocation
            && (&ToolResultTarget::from(&call) != target || call.arguments != *arguments)
        {
            return Err("delegated tool call differs from its original ledger artifact".into());
        }
        return Ok(None);
    }
    if decode_worker_environment_release(envelope)?.is_some() {
        return Err("a release cannot serve as an invocation source".into());
    }
    let decoder = decoder.ok_or("delegation requires its owning door decoder")?;
    let call = decoder(
        &ctx,
        envelope,
        ToolDoorArtifactDecodePurpose::HistoricalIdentity,
    )
    .map_err(|e| e.to_string())?
    .ok_or("the owning door did not identify a delegated invocation")?;
    if let Some((target, arguments)) = invocation {
        if &ToolResultTarget::from(&call) != target || call.arguments != *arguments {
            return Err("owner identity differs from the dispatched tool call".into());
        }
        if tool_door_has_exact_admitted_result(&ctx, source, &call, envelope, decoder)? {
            return Err("owner-decoded tool invocation already has an admitted result".into());
        }
    }
    let descriptor_hash = pins
        .get(&call.tool)
        .ok_or("the owning door has no descriptor pin for the decoded tool")?
        .clone();
    let decoded = DecodedCall {
        movement_digest: tool_door_movement_digest(source)?,
        source_label: envelope
            .read_artifact_manifest()
            .map_err(|e| e.to_string())?
            .label,
        descriptor_hash,
        tool: call.tool,
        correlation_id: call
            .correlation_id
            .ok_or("owner-decoded invocation has no correlation")?,
        arguments: call.arguments,
    };
    let bytes = serde_json::to_vec(&decoded).map_err(|e| e.to_string())?;
    if bytes.len() as u64 > maximum {
        return Err("owner-decoded invocation exceeds its payload limit".into());
    }
    Ok(Some(bytes))
}

pub(super) fn resolve(
    ctx: &InterfaceLiftContext,
    source: &Movement,
    envelope: &InterfaceInvocationEnvelope,
    proof: Option<(&str, &[u8])>,
) -> Result<(ToolCallArtifact, Option<String>, ToolProcessEnvelope), String> {
    let captured =
        ToolProcessEnvelope::capture(envelope, source.seq.0, &ctx.required_host_io_limits()?)?;
    attest_tool_process_source_interface(&ctx.interface, captured.metadata.as_ref())
        .map_err(tool_process_error_message)?;
    let (call, pin) = decode(source, envelope, proof)?;
    require_tool_in_invocation_grant(&captured, &call.tool)?;
    Ok((call, pin, captured))
}

fn decode(
    source: &Movement,
    envelope: &InterfaceInvocationEnvelope,
    proof: Option<(&str, &[u8])>,
) -> Result<(ToolCallArtifact, Option<String>), String> {
    if let Some(call) = decode_tool_call(envelope)? {
        if proof.is_some() {
            return Err("a ledger tool call cannot be replaced by a door decode".into());
        }
        return Ok((call, None));
    }
    if decode_worker_environment_release(envelope)?.is_some() {
        return Err("a release cannot serve as an invocation source".into());
    }
    let (expected, bytes) =
        proof.ok_or("delegated source requires a decode from its owning door")?;
    if ContentHash::of_bytes(bytes).to_hex() != expected {
        return Err("delegated owner decode differs from the door's pinned bytes".into());
    }
    let decoded: DecodedCall = serde_json::from_slice(bytes)
        .map_err(|e| format!("invalid delegated owner decode: {e}"))?;
    let label = envelope
        .read_artifact_manifest()
        .map_err(|e| e.to_string())?
        .label;
    if decoded.movement_digest != tool_door_movement_digest(source)?
        || decoded.source_label != label
        || source.artifact.as_ref() != Some(&envelope.artifact)
        || source
            .invocation_metadata
            .as_ref()
            .and_then(|m| m.invocation())
            != envelope.metadata.as_ref()
        || decoded.tool.is_empty()
        || decoded.tool.trim() != decoded.tool
        || decoded.correlation_id.is_empty()
        || decoded.correlation_id.trim() != decoded.correlation_id
        || !decoded.arguments.is_object()
    {
        return Err("delegated owner decode does not match its exact movement and call".into());
    }
    Ok((
        ToolCallArtifact {
            tool: decoded.tool,
            arguments: decoded.arguments,
            correlation_id: Some(decoded.correlation_id),
            label: None,
            source_interface_evidence: BTreeMap::new(),
        },
        Some(decoded.descriptor_hash),
    ))
}

pub(super) fn check_descriptor(
    pin: &str,
    canonical_hash: &str,
    process: &ToolProcessDeclaration,
) -> Result<(), String> {
    if pin != canonical_hash {
        return Err("owner decode differs from the pinned tool descriptor".into());
    }
    if process.authority.has_argument_paths() {
        return Err("owner decode cannot authorize invocation argument paths".into());
    }
    Ok(())
}
