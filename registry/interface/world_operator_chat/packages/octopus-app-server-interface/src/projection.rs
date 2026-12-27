pub const INTERFACE_ARTIFACT_OUTPUT_LABEL: &str = "interface.artifact.output";

pub const COMMAND_EXECUTION_STARTED_LABEL: &str = "command_execution.started";

pub const COMMAND_EXECUTION_COMPLETED_LABEL: &str = "command_execution.completed";

pub const AGENT_MESSAGE_DELTA_LABEL: &str = "agent.message.delta";

pub const OPERATOR_APPROVAL_REQUEST_LABEL: &str = "operator.approval.request";

pub const OPERATOR_APPROVAL_RESPONSE_LABEL: &str = "operator.approval.response";

pub const OPERATOR_ELICITATION_REQUEST_LABEL: &str = "operator.elicitation.request";

pub const OPERATOR_ELICITATION_RESPONSE_LABEL: &str = "operator.elicitation.response";

pub const HOOK_RESULT_LABEL: &str = "hook.result";

pub const TOOL_CALL_LABEL: &str = "tool.call";

pub const TURN_EXEC_COMMAND_LABEL: &str = "turn.exec.command";

pub const TURN_REASONING_LABEL: &str = "turn.reasoning";

pub const TURN_TOKEN_USAGE_LABEL: &str = "turn.token_usage";

pub const TURN_PLAN_UPDATE_LABEL: &str = "turn.plan.update";

pub const TURN_WEB_SEARCH_LABEL: &str = "turn.web_search";

pub const TURN_USER_MESSAGE_LABEL: &str = "turn.user_message";

pub const OPERATOR_USER_INPUT_REQUEST_LABEL: &str = "operator.user_input.request";

pub const OPERATOR_USER_INPUT_RESPONSE_LABEL: &str = "operator.user_input.response";

pub const HOOK_CATALOG_LABEL: &str = "hook.catalog";

pub const GOAL_STATUS_LABEL: &str = "goal.status";

pub const ACCOUNT_RATE_LIMITS_LABEL: &str = "account.rate_limits";

pub const ACCOUNT_TOKEN_USAGE_LABEL: &str = "account.token_usage";

pub const TURN_ERROR_LABEL: &str = "turn.error";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperatorPermissionDecision {
    Accept,
    Decline,
    Cancel,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OperatorPermissionPersistence {
    Once,
    Session,
    Always,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperatorPermissionChoice {
    pub decision: OperatorPermissionDecision,
    pub persistence: OperatorPermissionPersistence,
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperatorPermissionOffer {
    pub client_interface: octopus_descriptors::InterfaceId,
    pub offered_choices: Vec<OperatorPermissionChoice>,
}

impl OperatorPermissionOffer {
    pub fn validate(&self) -> Result<(), String> {
        let client = self.client_interface.as_str();
        if client.is_empty() || client.trim() != client || client.len() > 4096
            || client.contains('\0') || self.offered_choices.is_empty()
            || self.offered_choices.len() > 6
            || self.offered_choices.iter().enumerate().any(|(index, choice)| {
                choice.decision == OperatorPermissionDecision::Cancel
                    || self.offered_choices[..index].contains(choice)
            }) {
            return Err("operator permission offer has invalid client or duplicate/invalid choices".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OperatorPermissionResponse {
    pub request_id: String,
    pub call_id: String,
    pub decision: OperatorPermissionDecision,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present_permission_persistence")]
    pub selected_persistence: Option<OperatorPermissionPersistence>,
}

fn present_permission_persistence<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<OperatorPermissionPersistence>, D::Error> {
    use serde::Deserialize;
    OperatorPermissionPersistence::deserialize(deserializer).map(Some)
}

impl OperatorPermissionResponse {
    pub fn validate(
        &self,
        request_id: &str,
        call_id: &str,
        offer: Option<&OperatorPermissionOffer>,
    ) -> Result<(), String> {
        if self.request_id != request_id || self.call_id != call_id {
            return Err("operator response differs from its exact original request/call".into());
        }
        if let Some(offer) = offer {
            offer.validate()?;
            if self.decision == OperatorPermissionDecision::Cancel {
                if self.selected_persistence.is_some() {
                    return Err("operator cancellation cannot select persistence".into());
                }
                return Ok(());
            }
            let persistence = self.selected_persistence.ok_or("operator response requires its offered persistence choice")?;
            if !offer.offered_choices.contains(&OperatorPermissionChoice { decision: self.decision, persistence }) {
                return Err("operator response selected a choice absent from the immutable offer".into());
            }
        } else if self.selected_persistence.is_some() {
            return Err("operator response selected persistence without an immutable offer".into());
        }
        Ok(())
    }
}
