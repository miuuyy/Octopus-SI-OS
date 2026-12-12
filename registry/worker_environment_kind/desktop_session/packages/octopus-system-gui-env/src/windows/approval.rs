use std::path::{Path, PathBuf};

use octopus_file_storage::windows as storage;
use octopus_interfaces::InterfaceInvocationEnvelope;
use octopus_tool_door_runtime::{
    InterfaceLiftContext, ToolDoorArtifactDecodeError, ToolDoorArtifactDecodePurpose,
    ToolProcessEnvironment,
};
use octopus_tool_handlers::{ToolCallArtifact, ToolResultArtifact, ToolResultError};
use octopus_worker_env::{WorkerEnvironmentFormation, WorkerEnvironmentId};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::{files, valid_hex};
use crate::app_authorization::{
    self as auth, create_record, read_record, record_path, AdmittedDecision, ApplicationInstance,
    ApplicationTarget, Decision, OperatorRequest, OriginalCall, PendingRequest,
};
use crate::config::DesktopConfig;
use crate::protocol::{
    application::{AppRef, Scope},
    NativeAppPolicy, NativeAppPolicyDecision, NativeAppPolicyTarget, NativeAppRisk,
};
use crate::DesktopOperation;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ApprovalTarget {
    app_id: String,
    name: String,
    window_id: Option<u64>,
    title: String,
    pid: Option<i32>,
    path: String,
    app_instance_id: Option<String>,
    handle: String,
    allow_persistent_approval: bool,
}

fn request_root(ctx: &InterfaceLiftContext, request_id: &str) -> Result<PathBuf, String> {
    let parent = ctx
        .interface_var_dir()
        .join(".tool-process-host-state/worker-environment-state");
    files::private_dir(&parent)?;
    let directory = storage::open_directory(&parent).map_err(|error| error.to_string())?;
    let mut result = None;
    for name in storage::names(&directory, 65536).map_err(|error| error.to_string())? {
        if !name.to_str().is_some_and(|name| valid_hex(name, 32)) {
            return Err("invalid desktop worker directory identity".into());
        }
        let root = parent.join(name);
        files::private_dir(&root)?;
        let path = record_path(&root, request_id, "request")?;
        if !path.try_exists().map_err(|error| error.to_string())? {
            continue;
        }
        let pending: PendingRequest = read_record(&path)?;
        let id = WorkerEnvironmentId::parse(pending.request.scope.worker_environment_id.clone())
            .map_err(|error| error.to_string())?;
        if octopus_tool_door_runtime::tool_door_durable_state_dir(ctx, &id)? != root
            || result.replace(root).is_some()
        {
            return Err("application approval did not resolve to exactly one formed room".into());
        }
    }
    result.ok_or_else(|| "no pending desktop application request for this operator response".into())
}

pub fn decode_gui_door_artifact(
    ctx: &InterfaceLiftContext,
    envelope: &InterfaceInvocationEnvelope,
    purpose: ToolDoorArtifactDecodePurpose,
) -> Result<Option<ToolCallArtifact>, ToolDoorArtifactDecodeError> {
    let dispatch = purpose == ToolDoorArtifactDecodePurpose::Dispatch;
    if envelope
        .read_artifact_manifest()
        .map_err(|error| error.to_string())?
        .label
        != "operator.approval.response"
    {
        let call =
            octopus_tool_door_runtime::default_tool_door_artifact_decoder(ctx, envelope, purpose)?;
        if let Some(call) = call.as_ref().filter(|_| dispatch) {
            let config = DesktopConfig::read(&ctx.interface_registry_dir())?;
            if call.tool == config.app_approval.resume_tool {
                return Err("desktop approval cannot be provided by a model tool.call".into());
            }
        }
        return Ok(call);
    }
    ctx.source_movement(envelope)?;
    let response: auth::ApprovalBody = serde_json::from_slice(
        &envelope
            .read_artifact_payload_bounded(65536)
            .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let root = request_root(ctx, &response.operator_approval_response.request_id)?;
    let door = ctx.owner_interface();
    let call = if dispatch {
        let config = DesktopConfig::read(&ctx.interface_registry_dir())?;
        auth::admit_response(ctx, &root, door, envelope, &config)?
    } else {
        auth::historical_identity(ctx, &root, door, envelope)?
    };
    Ok(Some(call))
}

fn policy_digest(policy: &NativeAppPolicy) -> String {
    hex::encode(Sha256::digest(octopus_descriptors::canonical_bytes(
        &json!(policy),
    )))
}

fn durable_dir(environment: &ToolProcessEnvironment) -> Result<&Path, String> {
    environment
        .durable_var_dir
        .as_deref()
        .ok_or_else(|| "desktop application approval requires durable formation state".into())
}

pub(super) fn request(
    environment: &ToolProcessEnvironment,
    config: &DesktopConfig,
    formation: &WorkerEnvironmentFormation,
    envelope: &InterfaceInvocationEnvelope,
    original: OriginalCall,
    operation: DesktopOperation,
    generation: &str,
    value: Value,
) -> Result<Value, String> {
    let root = durable_dir(environment)?;
    let target: ApprovalTarget = serde_json::from_value(value)
        .map_err(|error| format!("invalid Windows application target: {error}"))?;
    if !valid_hex(&target.app_id, 32)
        || !valid_hex(&target.handle, 16)
        || target.title.contains('\0')
        || target.title.len() > 3072
        || storage::normalize(Path::new(&target.path))
            .map_err(|error| error.to_string())?
            .as_os_str()
            != target.path.as_str()
    {
        return Err("invalid Windows application or window identity".into());
    }
    let (instance, warning) = match operation {
        DesktopOperation::AppLaunch if original.arguments["app_id"] == target.app_id
            && target.window_id.is_none() && target.pid.is_none() && target.app_instance_id.is_none() =>
            (None, "Allow this application to launch. Access to its windows requires a separate decision.".to_string()),
        DesktopOperation::AppState if original.arguments["app"]["app_id"] == target.app_id
            && target.window_id.is_some_and(|id| id > 0 && original.arguments["app"]["window_id"] == id) => {
            let instance_id = target.app_instance_id.filter(|id| valid_hex(id, 16)).ok_or("window has no exact instance identity")?;
            (Some(ApplicationInstance {
                app: AppRef { host_generation: generation.into(), app_instance_id: instance_id },
                process_id: target.pid.ok_or("window has no process identity")?,
                launch_time_unix_ms: None,
            }), format!("View and interact with this application. Selected window #{} — {}", original.arguments["app"]["window_id"], target.title))
        },
        _ => return Err("desktop host requested permission outside the selected application operation".into()),
    };
    let application = ApplicationTarget {
        bundle_id: target.app_id,
        bundle_path: target.path,
        display_name: target.name,
        instance,
    };
    let policy = NativeAppPolicy {
        decision: NativeAppPolicyDecision::Allowed,
        allow_persistent_approval: target.allow_persistent_approval,
        risk: NativeAppRisk::High,
        warning_subtitle: Some(warning),
        target: NativeAppPolicyTarget {
            bundle_id: application.bundle_id.clone(),
            bundle_path: application.bundle_path.clone(),
            display_name: application.display_name.clone(),
        },
    };
    let approval = &config.app_approval;
    let offer = auth::permission_offer(
        approval.operator_interface.clone(),
        &policy,
        target.allow_persistent_approval,
    );
    let scope = Scope {
        host_generation: generation.into(),
        worker_environment_id: formation.worker_environment_id.to_string(),
        formation_pin: formation.formation_pin.clone(),
    };
    let request = OperatorRequest::new(
        original,
        scope,
        application,
        approval.resume_tool.clone(),
        Some(policy.clone()),
        Some(offer),
    )?;
    let metadata = envelope.metadata().map_err(|error| error.to_string())?;
    let bindings = metadata
        .checkpoint_binding_policy
        .as_ref()
        .ok_or("desktop call has no admitted source")?;
    let pending = PendingRequest {
        request,
        native_target_handle: target.handle,
        operator_interface: approval.operator_interface.clone(),
        provider_interface: bindings.inbound.interface.clone(),
        native_policy_digest: Some(policy_digest(&policy)),
        native_policy: Some(policy),
    };
    pending.validate_config(approval)?;
    create_record(
        &record_path(root, &pending.request.request_id, "request")?,
        &pending,
    )?;
    Ok(json!({"accepted":true, "operator_request":pending.request, "effect_performed":false}))
}

pub(super) struct Continuation {
    pub request: OperatorRequest,
    pub admitted: AdmittedDecision,
    pub wire: Value,
}

impl Continuation {
    pub fn load(
        environment: &ToolProcessEnvironment,
        config: &DesktopConfig,
        formation: &WorkerEnvironmentFormation,
        envelope: &InterfaceInvocationEnvelope,
        call: &ToolCallArtifact,
        source_movement_seq: u64,
    ) -> Result<Self, String> {
        let root = durable_dir(environment)?;
        let id = call.arguments["request_id"]
            .as_str()
            .ok_or("missing desktop approval identity")?;
        let pending: PendingRequest = read_record(&record_path(root, id, "request")?)?;
        pending.validate_config(&config.app_approval)?;
        let admitted: AdmittedDecision = read_record(&record_path(root, id, "decision")?)?;
        let request = pending.request;
        admitted.validate(&request)?;
        let payload = envelope
            .read_artifact_payload_bounded(65536)
            .map_err(|error| error.to_string())?;
        let response: auth::ApprovalBody =
            serde_json::from_slice(&payload).map_err(|error| error.to_string())?;
        let answer = response.operator_approval_response;
        let original = &request.original;
        let metadata = envelope.metadata().map_err(|error| error.to_string())?;
        let inbound = &metadata
            .checkpoint_binding_policy
            .as_ref()
            .ok_or("missing desktop approval binding")?
            .inbound
            .interface;
        if !valid_hex(&pending.native_target_handle, 16)
            || pending.native_policy.as_ref().map(policy_digest) != pending.native_policy_digest
            || pending.native_policy.is_none()
            || request.request_id != id
            || request.resume.tool != call.tool
            || call.correlation_id.as_ref() != Some(&request.resume.correlation_id)
            || request.scope.worker_environment_id != formation.worker_environment_id.as_str()
            || request.scope.formation_pin != formation.formation_pin
            || original.run != formation.run
            || original.ee != formation.ee
            || original.worker != formation.worker
            || original.door_interface != formation.door_interface
            || !formation.granted_tools.contains(&original.tool)
            || !formation
                .tool_descriptor_hashes
                .contains_key(&original.tool)
            || original.source_movement_seq >= source_movement_seq
            || admitted.operator_interface != pending.operator_interface
            || inbound != &pending.operator_interface
            || admitted.operator_artifact != envelope.artifact
            || admitted.operator_artifact.id.as_str()
                != format!(
                    "operator.approval.response:{}",
                    envelope.artifact.content.to_hex()
                )
            || admitted.request_id != answer.request_id
            || admitted.call_id != answer.call_id
            || admitted.decision != answer.decision
            || admitted.selected_persistence != answer.selected_persistence
        {
            return Err("desktop continuation does not match its exact admitted operator response and formation".into());
        }
        let mut wire = json!({
            "request_id":id,"call_id":admitted.call_id,"decision":admitted.decision,
            "handle":pending.native_target_handle,"application":request.application,
            "original":original,"operator_artifact":admitted.operator_artifact,
        });
        if let Some(choice) = admitted.selected_persistence {
            wire["selected_persistence"] = json!(choice);
        }
        Ok(Self {
            request,
            admitted,
            wire,
        })
    }

    pub fn begin(
        &self,
        environment: &ToolProcessEnvironment,
        generation: &str,
    ) -> Result<(), ToolResultError> {
        if self.request.scope.host_generation != generation {
            return Err(ToolResultError::new(
                "application_changed",
                "This Computer Use request belongs to a previous client. Request fresh state.",
            ));
        }
        let marker = durable_dir(environment)
            .and_then(|root| record_path(root, &self.request.request_id, "consumed"))
            .map_err(|error| ToolResultError::new("approval_unavailable", error))?;
        if marker
            .try_exists()
            .map_err(|error| ToolResultError::new("approval_unavailable", error.to_string()))?
        {
            return Err(super::transport::uncertain());
        }
        create_record(&marker, &self.admitted)
            .map_err(|error| ToolResultError::new("approval_unavailable", error))
    }

    pub fn result(self, result: Result<Value, ToolResultError>) -> Value {
        let original = self.request.original;
        let correlation = Some(original.correlation_id);
        let result = match result {
            Ok(body) if self.admitted.decision == Decision::Accept => {
                ToolResultArtifact::success(&original.tool, correlation, body)
            }
            Ok(_) => ToolResultArtifact::failure(
                &original.tool,
                correlation,
                super::transport::uncertain(),
            ),
            Err(error) => ToolResultArtifact::failure(&original.tool, correlation, error),
        };
        json!({"request_id":self.request.request_id,"original_result":result})
    }
}
